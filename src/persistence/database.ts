import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { RunCheckpoint } from '../executor';
import { TraceEvent } from '../observability';
import { OwnerRecord, ProductRecord } from '../registries';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export type ActionLedgerStatus = 'started' | 'completed' | 'failed_unknown_external' | 'failed_retryable';

export interface ActionLedgerEntry {
  idempotencyKey: string;
  actionKind: string;
  targetId: string;
  status: ActionLedgerStatus;
  resultJson: string | null;
  externalRef: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SandboxMessageRecord {
  id: string;
  prospectId: string;
  to: string;
  from: string;
  subject: string;
  body: string;
  status: 'draft' | 'pending_approval' | 'sent' | 'received' | 'blocked';
  productVersion?: string;
  ownerVersion?: string;
  idempotencyKey?: string;
  createdAt: string;
}

export interface SandboxCallBookingRecord {
  id: string;
  prospectId: string;
  contactEmail: string;
  slotIso: string;
  productId: string;
  notes: string;
  qualified: boolean;
  createdAt: string;
}

export interface MarketReplayStateRecord {
  runId: string;
  marketId: string;
  seed: string;
  currentDay: number;
  completed: boolean;
  stateJson: string;
  updatedAt: string;
}

export interface OwnerControlLogRecord {
  id: number;
  action: 'pause' | 'resume';
  actorId: string;
  reason: string | null;
  changedAt: string;
}

export interface UsageCostProviderModelSummary {
  provider: string;
  model: string;
  measurementCount: number;
  recordedTokens: number | null;
  measuredCostUsd: number | null;
  estimatedCostUsd: number | null;
  zeroMockMeasurements: number;
  unknownCostMeasurements: number;
}

export interface UsageCostSummary {
  scope: 'operational' | 'evaluation' | 'replay' | 'all';
  measurementCount: number;
  recordedTokens: number | null;
  measuredCostUsd: number | null;
  estimatedCostUsd: number | null;
  zeroMockMeasurements: number;
  unknownCostMeasurements: number;
  byProviderModel: UsageCostProviderModelSummary[];
  byRun: Array<{
    runId: string;
    measurementCount: number;
    recordedTokens: number | null;
    measuredCostUsd: number | null;
    estimatedCostUsd: number | null;
  }>;
  unavailableReason: string;
}

/**
 * Shared SQLite database for the entire Northstar Operator Agent (`node:sqlite`).
 * Extends the exact same schema used by Stage 4 `SqlApprovalStore`.
 *
 * All writes use WAL mode and explicit transactions (`BEGIN IMMEDIATE`/`COMMIT`)
 * where atomicity matters (idempotency claims, approvals, event claims, checkpoints).
 */
export class OperatorDatabase {
  public readonly db: DatabaseSyncType;

  constructor(public readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS companies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        industry TEXT NOT NULL,
        size_band TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prospects (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        contact_name TEXT NOT NULL,
        contact_role TEXT NOT NULL,
        sandbox_email TEXT NOT NULL,
        approved_for_contact INTEGER NOT NULL DEFAULT 1,
        opted_out INTEGER NOT NULL DEFAULT 0,
        opt_out_at TEXT,
        opt_out_reason TEXT,
        pipeline_status TEXT NOT NULL DEFAULT 'new',
        product_id TEXT,
        hours_since_last_outbound REAL,
        unanswered_outbound_count INTEGER NOT NULL DEFAULT 0,
        pilot_accepted INTEGER NOT NULL DEFAULT 0,
        approved_discount_percent REAL NOT NULL DEFAULT 0,
        hidden_facts_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL,
        FOREIGN KEY (company_id) REFERENCES companies(id)
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (prospect_id) REFERENCES prospects(id)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        prospect_id TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
        status TEXT NOT NULL CHECK (status IN ('draft', 'pending_approval', 'sent', 'received', 'blocked')),
        body TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        sender_address TEXT NOT NULL DEFAULT '',
        recipient_address TEXT NOT NULL DEFAULT '',
        product_version TEXT,
        owner_version TEXT,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id)
      );

      CREATE TABLE IF NOT EXISTS pipeline_states (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor_agent TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_runs (
        run_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_version TEXT NOT NULL,
        prospect_id TEXT,
        status TEXT NOT NULL,
        turns_executed INTEGER NOT NULL DEFAULT 0,
        accumulated_cost_usd REAL NOT NULL DEFAULT 0,
        reason TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_checkpoints (
        run_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('paused', 'resumed', 'discarded')),
        checkpoint_json TEXT NOT NULL,
        saved_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        requested_action TEXT NOT NULL,
        requesting_agent TEXT NOT NULL,
        prospect_id TEXT,
        product_id TEXT,
        reason TEXT NOT NULL,
        evidence_summary TEXT NOT NULL DEFAULT '',
        owner_rule_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
        approving_owner TEXT,
        decision_note TEXT,
        checkpoint_json TEXT,
        final_action_result TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS product_versions (
        product_id TEXT NOT NULL,
        version TEXT NOT NULL,
        record_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (product_id, version)
      );

      CREATE TABLE IF NOT EXISTS rule_versions (
        owner_id TEXT NOT NULL,
        version TEXT NOT NULL,
        record_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, version)
      );

      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('prospect', 'work', 'business')),
        subject_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        source TEXT NOT NULL,
        protected_flag INTEGER NOT NULL DEFAULT 0,
        supersedes_id TEXT,
        replaced_by_id TEXT,
        forgotten_at TEXT,
        forget_reason TEXT,
        dedup_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_scope_subject ON memory_entries(scope, subject_id);

      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        prospect_id TEXT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        scheduled_for TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_due ON events(status, scheduled_for);

      CREATE TABLE IF NOT EXISTS action_idempotency (
        idempotency_key TEXT PRIMARY KEY,
        action_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('started', 'completed', 'failed_unknown_external', 'failed_retryable')),
        result_json TEXT,
        external_ref TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delivery_orders (
        order_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        product_id TEXT NOT NULL,
        product_version TEXT NOT NULL,
        prospect_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        state TEXT NOT NULL,
        external_order_ref TEXT,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS manual_review_intakes (
        intake_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        product_id TEXT NOT NULL,
        product_version TEXT NOT NULL,
        prospect_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        review_scope TEXT NOT NULL,
        required_info_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('pending_review', 'approved', 'rejected', 'failed')
        ),
        external_ref TEXT,
        last_error TEXT,
        submitted_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (prospect_id) REFERENCES prospects(id)
      );

      CREATE TABLE IF NOT EXISTS traces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        prospect_id TEXT,
        simulated_day INTEGER,
        outcome TEXT NOT NULL,
        cost_usd REAL,
        cost_source TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cost_measurements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        prospect_id TEXT,
        simulated_day INTEGER,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        total_tokens INTEGER,
        cost_usd REAL,
        cost_source TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS owner_control_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL CHECK (action IN ('pause', 'resume')),
        actor_id TEXT NOT NULL,
        reason TEXT,
        changed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sandbox_calendar_bookings (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL,
        contact_email TEXT NOT NULL,
        slot_iso TEXT NOT NULL,
        product_id TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        qualified INTEGER NOT NULL DEFAULT 0 CHECK (qualified IN (0, 1)),
        created_at TEXT NOT NULL,
        UNIQUE (prospect_id, slot_iso),
        FOREIGN KEY (prospect_id) REFERENCES prospects(id)
      );

      CREATE TABLE IF NOT EXISTS market_replay_runs (
        run_id TEXT PRIMARY KEY,
        market_id TEXT NOT NULL,
        seed TEXT NOT NULL,
        current_day INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.migrateMessagesTable();
    this.migrateProspectReviewConsent();
    this.createFactoryEndpointTables();
  }

  createFactoryEndpointTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS factory_relay_messages (
        message_id_hmac TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (
          state IN ('received', 'acked', 'processing', 'reply_pending', 'replied', 'indeterminate')
        ),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT CHECK (
          last_error_code IS NULL OR last_error_code IN (
            'malformed_message', 'ack_failed', 'operation_failed',
            'reply_failed', 'storage_failed', 'decryption_failed'
          )
        ),
        key_version INTEGER NOT NULL,
        message_nonce TEXT NOT NULL,
        message_ciphertext TEXT NOT NULL,
        message_auth_tag TEXT NOT NULL,
        reply_nonce TEXT,
        reply_ciphertext TEXT,
        reply_auth_tag TEXT,
        received_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        lease_owner TEXT,
        lease_expires_at TEXT,
        metadata_mac TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_factory_relay_messages_recovery
        ON factory_relay_messages(state, received_at);

      CREATE TABLE IF NOT EXISTS factory_endpoint_key_check (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        key_version INTEGER NOT NULL,
        nonce TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        auth_tag TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS factory_endpoint_idempotency (
        namespace TEXT NOT NULL CHECK (namespace IN (
          'order_id', 'request_id', 'webhook_id', 'event_id',
          'operator_run_id', 'operator_event_id', 'operator_stop_id'
        )),
        identifier_hmac TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'processing', 'completed', 'failed_unknown_external', 'failed_retryable', 'indeterminate'
        )),
        key_version INTEGER NOT NULL,
        request_nonce TEXT NOT NULL,
        request_ciphertext TEXT NOT NULL,
        request_auth_tag TEXT NOT NULL,
        result_nonce TEXT,
        result_ciphertext TEXT,
        result_auth_tag TEXT,
        response_nonce TEXT,
        response_ciphertext TEXT,
        response_auth_tag TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        metadata_mac TEXT NOT NULL,
        PRIMARY KEY (namespace, identifier_hmac)
      );
    `);
  }

  private migrateMessagesTable(): void {
    const columns = this.db.prepare('PRAGMA table_info(messages)').all() as unknown as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));

    if (!names.has('subject')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN subject TEXT NOT NULL DEFAULT ''");
    }
    if (!names.has('sender_address')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN sender_address TEXT NOT NULL DEFAULT ''");
    }
    if (!names.has('recipient_address')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN recipient_address TEXT NOT NULL DEFAULT ''");
    }

    this.db.exec(`
      UPDATE messages
      SET subject = COALESCE(
        (SELECT c.subject FROM conversations c WHERE c.id = messages.conversation_id),
        ''
      )
      WHERE subject = '';

      UPDATE messages
      SET sender_address = COALESCE(
        (SELECT p.sandbox_email FROM prospects p WHERE p.id = messages.prospect_id),
        ''
      )
      WHERE direction = 'inbound' AND sender_address = '';

      UPDATE messages
      SET recipient_address = COALESCE(
        (SELECT p.sandbox_email FROM prospects p WHERE p.id = messages.prospect_id),
        ''
      )
      WHERE direction = 'outbound' AND recipient_address = '';
    `);
  }

  private migrateProspectReviewConsent(): void {
    const columns = this.db.prepare('PRAGMA table_info(prospects)').all() as unknown as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has('review_accepted')) {
      this.db.exec('ALTER TABLE prospects ADD COLUMN review_accepted INTEGER NOT NULL DEFAULT 0');
    }
  }

  private ensureSandboxConversation(prospectId: string, subject: string, now: string): string {
    const existing = this.db
      .prepare('SELECT id FROM conversations WHERE prospect_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(prospectId) as { id: string } | undefined;
    if (existing) return existing.id;

    const conversationId = `conv-sandbox-${crypto.randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO conversations (id, prospect_id, subject, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(conversationId, prospectId, subject, now, now);
    return conversationId;
  }

  private mapSandboxMessage(row: {
    id: string;
    conversation_id: string;
    prospect_id: string;
    direction: 'inbound' | 'outbound';
    status: 'draft' | 'pending_approval' | 'sent' | 'received' | 'blocked';
    body: string;
    subject: string;
    sender_address: string;
    recipient_address: string;
    product_version: string | null;
    owner_version: string | null;
    idempotency_key: string | null;
    created_at: string;
  }): SandboxMessageRecord {
    return {
      id: row.id,
      prospectId: row.prospect_id,
      to: row.recipient_address,
      from: row.sender_address,
      subject: row.subject,
      body: row.body,
      status: row.status,
      productVersion: row.product_version ?? undefined,
      ownerVersion: row.owner_version ?? undefined,
      idempotencyKey: row.idempotency_key ?? undefined,
      createdAt: row.created_at
    };
  }

  private getSandboxMessageByIdempotencyKey(idempotencyKey: string): SandboxMessageRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE idempotency_key = ?
           AND direction = 'outbound'
           AND status = 'sent'`
      )
      .get(idempotencyKey) as Parameters<typeof this.mapSandboxMessage>[0] | undefined;
    return row ? this.mapSandboxMessage(row) : undefined;
  }

  createSandboxDraft(input: {
    id?: string;
    prospectId: string;
    to: string;
    from: string;
    subject: string;
    body: string;
    productVersion?: string;
    ownerVersion?: string;
    idempotencyKey?: string;
    createdAt?: string;
  }): SandboxMessageRecord {
    const now = input.createdAt ?? new Date().toISOString();
    const id = input.id ?? `mail-draft-${crypto.randomUUID()}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const conversationId = this.ensureSandboxConversation(input.prospectId, input.subject, now);
      this.db
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, prospect_id, direction, status, body,
             subject, sender_address, recipient_address, product_version,
             owner_version, idempotency_key, created_at
           ) VALUES (?, ?, ?, 'outbound', 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          conversationId,
          input.prospectId,
          input.body,
          input.subject,
          input.from,
          input.to,
          input.productVersion ?? null,
          input.ownerVersion ?? null,
          input.idempotencyKey ?? null,
          now
        );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listSandboxMessagesForProspect(input.prospectId).find((message) => message.id === id)!;
  }

  recordSandboxInbound(input: {
    id?: string;
    prospectId: string;
    to: string;
    from: string;
    subject: string;
    body: string;
    createdAt?: string;
  }): SandboxMessageRecord {
    const now = input.createdAt ?? new Date().toISOString();
    const id = input.id ?? `mail-in-${crypto.randomUUID()}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(id) as Parameters<typeof this.mapSandboxMessage>[0] | undefined;
      if (existing) {
        const message = this.mapSandboxMessage(existing);
        if (
          existing.direction !== 'inbound' ||
          message.status !== 'received' ||
          message.prospectId !== input.prospectId ||
          message.to !== input.to ||
          message.from !== input.from ||
          message.subject !== input.subject ||
          message.body !== input.body ||
          message.createdAt !== now
        ) {
          throw new Error('Sandbox inbound idempotency conflict for an existing message id.');
        }
        this.db.exec('COMMIT');
        return message;
      }

      const conversationId = this.ensureSandboxConversation(input.prospectId, input.subject, now);
      this.db
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, prospect_id, direction, status, body,
             subject, sender_address, recipient_address, product_version,
             owner_version, idempotency_key, created_at
           ) VALUES (?, ?, ?, 'inbound', 'received', ?, ?, ?, ?, NULL, NULL, NULL, ?)`
        )
        .run(
          id,
          conversationId,
          input.prospectId,
          input.body,
          input.subject,
          input.from,
          input.to,
          now
        );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listSandboxMessagesForProspect(input.prospectId).find((message) => message.id === id)!;
  }

  sendSandboxMessage(input: {
    id?: string;
    prospectId: string;
    to: string;
    from: string;
    subject: string;
    body: string;
    productVersion?: string;
    ownerVersion?: string;
    idempotencyKey: string;
    createdAt?: string;
  }): { email: SandboxMessageRecord; deduplicated: boolean } {
    const now = input.createdAt ?? new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    let transactionActive = true;
    try {
      const existing = this.getSandboxMessageByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        this.db.exec('COMMIT');
        transactionActive = false;
        return { email: existing, deduplicated: true };
      }

      const conflictingMessage = this.db
        .prepare('SELECT id, direction, status FROM messages WHERE idempotency_key = ?')
        .get(input.idempotencyKey) as
        | { id: string; direction: string; status: string }
        | undefined;
      if (conflictingMessage) {
        if (conflictingMessage.direction !== 'outbound' || conflictingMessage.status !== 'draft') {
          throw new Error(
            `Idempotency key conflict: message "${conflictingMessage.id}" has status ` +
              `"${conflictingMessage.status}" and direction "${conflictingMessage.direction}".`
          );
        }

        const releasedDraft = this.db
          .prepare(
            `UPDATE messages
             SET idempotency_key = NULL
             WHERE id = ?
               AND idempotency_key = ?
               AND direction = 'outbound'
               AND status = 'draft'`
          )
          .run(conflictingMessage.id, input.idempotencyKey);
        if (Number(releasedDraft.changes ?? 0) !== 1) {
          throw new Error(
            `Could not release draft idempotency key "${input.idempotencyKey}" for sending.`
          );
        }
      }

      const id = input.id ?? `mail-sent-${crypto.randomUUID()}`;
      const conversationId = this.ensureSandboxConversation(input.prospectId, input.subject, now);
      this.db
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, prospect_id, direction, status, body,
             subject, sender_address, recipient_address, product_version,
             owner_version, idempotency_key, created_at
           ) VALUES (?, ?, ?, 'outbound', 'sent', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          conversationId,
          input.prospectId,
          input.body,
          input.subject,
          input.from,
          input.to,
          input.productVersion ?? null,
          input.ownerVersion ?? null,
          input.idempotencyKey,
          now
        );
      this.db
        .prepare(
          `UPDATE prospects
           SET hours_since_last_outbound = 0,
               unanswered_outbound_count = unanswered_outbound_count + 1,
               updated_at = ?
           WHERE id = ?`
        )
        .run(now, input.prospectId);
      const email = this.listSandboxMessagesForProspect(input.prospectId).find((message) => message.id === id);
      if (!email) throw new Error(`Failed to read newly inserted sandbox message "${id}".`);
      this.db.exec('COMMIT');
      transactionActive = false;
      return { email, deduplicated: false };
    } catch (err) {
      if (transactionActive) {
        this.db.exec('ROLLBACK');
        transactionActive = false;
      }
      throw err;
    }
  }

  listSandboxMessages(): SandboxMessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages ORDER BY created_at ASC, id ASC')
      .all() as unknown as Parameters<typeof this.mapSandboxMessage>[0][];
    return rows.map((row) => this.mapSandboxMessage(row));
  }

  listSandboxMessagesForProspect(prospectId: string): SandboxMessageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE prospect_id = ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(prospectId) as unknown as Parameters<typeof this.mapSandboxMessage>[0][];
    return rows.map((row) => this.mapSandboxMessage(row));
  }

  createSandboxCallBooking(input: {
    id?: string;
    prospectId: string;
    contactEmail: string;
    slotIso: string;
    productId: string;
    notes?: string;
    qualified?: boolean;
    createdAt?: string;
  }): { booking: SandboxCallBookingRecord; deduplicated: boolean } {
    const now = input.createdAt ?? new Date().toISOString();
    const slotTime = new Date(input.slotIso).getTime();
    if (!Number.isFinite(slotTime)) throw new Error('Sandbox calendar slotIso must be a valid date.');
    const slotIso = new Date(slotTime).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          `SELECT id, prospect_id, contact_email, slot_iso, product_id, notes, qualified, created_at
           FROM sandbox_calendar_bookings`
        )
        .all() as Array<{
            id: string;
            prospect_id: string;
            contact_email: string;
            slot_iso: string;
            product_id: string;
            notes: string;
            qualified: number;
            created_at: string;
          }>;
      const existingSlot = existing.find((booking) => new Date(booking.slot_iso).getTime() === slotTime);
      if (existingSlot && existingSlot.prospect_id !== input.prospectId) {
        throw new Error('Sandbox calendar slot is unavailable because another prospect is booked.');
      }

      if (existingSlot) {
        const booking: SandboxCallBookingRecord = {
          id: existingSlot.id,
          prospectId: existingSlot.prospect_id,
          contactEmail: existingSlot.contact_email,
          slotIso: existingSlot.slot_iso,
          productId: existingSlot.product_id,
          notes: existingSlot.notes,
          qualified: existingSlot.qualified === 1,
          createdAt: existingSlot.created_at
        };
        if (
          booking.contactEmail !== input.contactEmail ||
          booking.productId !== input.productId ||
          booking.qualified !== (input.qualified === true)
        ) {
          throw new Error('Sandbox calendar idempotency conflict for an existing prospect and time slot.');
        }
        this.db.exec('COMMIT');
        return { booking, deduplicated: true };
      }

      const id = input.id ?? `cal-${crypto.randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO sandbox_calendar_bookings (
             id, prospect_id, contact_email, slot_iso, product_id, notes, qualified, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.prospectId,
          input.contactEmail,
          slotIso,
          input.productId,
          input.notes ?? '',
          input.qualified === true ? 1 : 0,
          now
        );
      const row = this.db
        .prepare(
          `SELECT id, prospect_id, contact_email, slot_iso, product_id, notes, qualified, created_at
           FROM sandbox_calendar_bookings WHERE id = ?`
        )
        .get(id) as
        | {
            id: string;
            prospect_id: string;
            contact_email: string;
            slot_iso: string;
            product_id: string;
            notes: string;
            qualified: number;
            created_at: string;
          }
        | undefined;
      if (!row) throw new Error('Sandbox calendar booking could not be read after insertion.');
      const booking: SandboxCallBookingRecord = {
        id: row.id,
        prospectId: row.prospect_id,
        contactEmail: row.contact_email,
        slotIso: row.slot_iso,
        productId: row.product_id,
        notes: row.notes,
        qualified: row.qualified === 1,
        createdAt: row.created_at
      };
      this.db.exec('COMMIT');
      return { booking, deduplicated: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listSandboxCallBookings(): SandboxCallBookingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, prospect_id, contact_email, slot_iso, product_id, notes, qualified, created_at
         FROM sandbox_calendar_bookings
         ORDER BY created_at ASC, id ASC`
      )
      .all() as unknown as Array<{
        id: string;
        prospect_id: string;
        contact_email: string;
        slot_iso: string;
        product_id: string;
        notes: string;
        qualified: number;
        created_at: string;
      }>;
    return rows.map((row) => ({
      id: row.id,
      prospectId: row.prospect_id,
      contactEmail: row.contact_email,
      slotIso: row.slot_iso,
      productId: row.product_id,
      notes: row.notes,
      qualified: row.qualified === 1,
      createdAt: row.created_at
    }));
  }

  countUniqueQualifiedProspectsBooked(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT prospect_id) AS count
         FROM sandbox_calendar_bookings
         WHERE qualified = 1`
      )
      .get() as { count: number | bigint };
    return Number(row.count);
  }

  getSandboxCallBookingCounts(): {
    totalBookings: number;
    uniqueProspectsBooked: number;
    qualifiedProspectsBooked: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_bookings,
           COUNT(DISTINCT prospect_id) AS unique_prospects,
           COUNT(DISTINCT CASE WHEN qualified = 1 THEN prospect_id END) AS qualified_prospects
         FROM sandbox_calendar_bookings`
      )
      .get() as {
        total_bookings: number | bigint;
        unique_prospects: number | bigint;
        qualified_prospects: number | bigint;
      };
    return {
      totalBookings: Number(row.total_bookings),
      uniqueProspectsBooked: Number(row.unique_prospects),
      qualifiedProspectsBooked: Number(row.qualified_prospects)
    };
  }

  getMarketReplayState(runId: string): MarketReplayStateRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM market_replay_runs WHERE run_id = ?')
      .get(runId) as
      | {
          run_id: string;
          market_id: string;
          seed: string;
          current_day: number;
          completed: number;
          state_json: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      runId: row.run_id,
      marketId: row.market_id,
      seed: row.seed,
      currentDay: row.current_day,
      completed: row.completed === 1,
      stateJson: row.state_json,
      updatedAt: row.updated_at
    };
  }

  saveMarketReplayState(input: Omit<MarketReplayStateRecord, 'updatedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO market_replay_runs (
           run_id, market_id, seed, current_day, completed, state_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           current_day = excluded.current_day,
           completed = excluded.completed,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at
         WHERE market_id = excluded.market_id AND seed = excluded.seed`
      )
      .run(
        input.runId,
        input.marketId,
        input.seed,
        input.currentDay,
        input.completed ? 1 : 0,
        input.stateJson,
        new Date().toISOString()
      );
    const persisted = this.getMarketReplayState(input.runId);
    if (!persisted || persisted.marketId !== input.marketId || persisted.seed !== input.seed) {
      throw new Error('Market replay state conflicts with an existing run identity.');
    }
  }

  recordOwnerVersion(owner: OwnerRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO rule_versions (owner_id, version, record_json, recorded_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(owner.id, owner.version, JSON.stringify(owner), new Date().toISOString());
  }

  recordProductVersion(product: ProductRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO product_versions (product_id, version, record_json, recorded_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(product.id, product.version, JSON.stringify(product), new Date().toISOString());
  }

  saveCheckpoint(checkpoint: RunCheckpoint): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO run_checkpoints (run_id, event_id, agent_id, status, checkpoint_json, saved_at, updated_at)
         VALUES (?, ?, ?, 'paused', ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           status = 'paused',
           checkpoint_json = excluded.checkpoint_json,
           updated_at = excluded.updated_at`
      )
      .run(
        checkpoint.runId,
        checkpoint.eventId,
        checkpoint.agentId,
        JSON.stringify(checkpoint),
        checkpoint.savedAt,
        now
      );
  }

  getCheckpoint(runId: string): { status: string; checkpoint: RunCheckpoint } | undefined {
    const row = this.db
      .prepare('SELECT status, checkpoint_json FROM run_checkpoints WHERE run_id = ?')
      .get(runId) as { status: string; checkpoint_json: string } | undefined;
    if (!row) return undefined;
    return { status: row.status, checkpoint: JSON.parse(row.checkpoint_json) as RunCheckpoint };
  }

  markCheckpointStatus(runId: string, status: 'resumed' | 'discarded'): void {
    this.db
      .prepare('UPDATE run_checkpoints SET status = ?, updated_at = ? WHERE run_id = ?')
      .run(status, new Date().toISOString(), runId);
  }

  recordPipelineTransition(input: {
    prospectId: string;
    fromState: string | null;
    toState: string;
    reason: string;
    actorAgent: string;
  }): void {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO pipeline_states (prospect_id, from_state, to_state, reason, actor_agent, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(input.prospectId, input.fromState, input.toState, input.reason, input.actorAgent, now);
      this.db
        .prepare('UPDATE prospects SET pipeline_status = ?, updated_at = ? WHERE id = ?')
        .run(input.toState, now, input.prospectId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  recordTrace(event: TraceEvent): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO traces (run_id, event_id, agent_id, prospect_id, simulated_day, outcome, cost_usd, cost_source, trace_json, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.runId,
        event.eventId,
        event.agentId,
        event.prospectId ?? null,
        event.simulatedDay ?? null,
        event.outcome,
        event.costUsd,
        event.costSource,
        JSON.stringify(event),
        now
      );
    this.db
      .prepare(
        `INSERT INTO cost_measurements (run_id, agent_id, prospect_id, simulated_day, provider, model, total_tokens, cost_usd, cost_source, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.runId,
        event.agentId,
        event.prospectId ?? null,
        event.simulatedDay ?? null,
        event.provider,
        event.model,
        event.usage?.totalTokens ?? null,
        event.costUsd,
        event.costSource,
        now
      );
  }

  recordOwnerControlAction(input: {
      action: 'pause' | 'resume';
      actorId: string;
      reason?: string;
  }): OwnerControlLogRecord {
      if (!input.actorId.trim()) throw new Error('Owner-control actorId must not be blank.');
      const changedAt = new Date().toISOString();
      const result = this.db
        .prepare(
          `INSERT INTO owner_control_log (action, actor_id, reason, changed_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(input.action, input.actorId, input.reason?.trim() || null, changedAt);
      return this.getOwnerControlLog().find((record) => record.id === Number(result.lastInsertRowid))!;
  }

  getOwnerControlLog(): OwnerControlLogRecord[] {
      const rows = this.db
        .prepare(
          `SELECT id, action, actor_id, reason, changed_at
           FROM owner_control_log
           ORDER BY changed_at ASC, id ASC`
        )
        .all() as Array<{
          id: number | bigint;
          action: 'pause' | 'resume';
          actor_id: string;
          reason: string | null;
          changed_at: string;
        }>;
      return rows.map((row) => ({
        id: Number(row.id),
        action: row.action,
        actorId: row.actor_id,
        reason: row.reason,
        changedAt: row.changed_at
      }));
  }

  getUsageCostSummary(scope: UsageCostSummary['scope'] = 'all'): UsageCostSummary {
      const rows = this.db
        .prepare(
          `SELECT run_id, agent_id, provider, model, total_tokens, cost_usd, cost_source
           FROM cost_measurements
           ORDER BY recorded_at ASC, id ASC`
        )
        .all() as Array<{
          run_id: string;
          agent_id: string;
          provider: string;
          model: string;
          total_tokens: number | bigint | null;
          cost_usd: number | null;
          cost_source: string;
        }>;

      const classify = (runId: string): Exclude<UsageCostSummary['scope'], 'all'> => {
        if (/^(stage1-|market-|evt-stage1-)/i.test(runId)) return 'replay';
        if (/^(eval-|evaluation-|repeated-|scenario-)/i.test(runId)) return 'evaluation';
        return 'operational';
      };
      const filtered = rows.filter((row) => scope === 'all' || classify(row.run_id) === scope);

      let recordedTokens: number | null = null;
      let measuredCostUsd: number | null = null;
      let estimatedCostUsd: number | null = null;
      let zeroMockMeasurements = 0;
      let unknownCostMeasurements = 0;
      const providerModels = new Map<string, UsageCostProviderModelSummary>();
      const runs = new Map<string, {
        runId: string;
        measurementCount: number;
        recordedTokens: number | null;
        measuredCostUsd: number | null;
        estimatedCostUsd: number | null;
      }>();

      for (const row of filtered) {
        const tokens = row.total_tokens === null ? null : Number(row.total_tokens);
        if (tokens !== null) {
          recordedTokens = (recordedTokens ?? 0) + tokens;
        }
        if (row.cost_source === 'measured' && typeof row.cost_usd === 'number') {
          measuredCostUsd = (measuredCostUsd ?? 0) + row.cost_usd;
        } else if (row.cost_source === 'estimated' && typeof row.cost_usd === 'number') {
          estimatedCostUsd = (estimatedCostUsd ?? 0) + row.cost_usd;
        } else if (row.cost_source === 'zero_mock') {
          zeroMockMeasurements += 1;
        } else {
          unknownCostMeasurements += 1;
        }

        const providerKey = `${row.provider}\u0000${row.model}`;
        const provider = providerModels.get(providerKey) ?? {
          provider: row.provider,
          model: row.model,
          measurementCount: 0,
          recordedTokens: null,
          measuredCostUsd: null,
          estimatedCostUsd: null,
          zeroMockMeasurements: 0,
          unknownCostMeasurements: 0
        };
        provider.measurementCount += 1;
        if (tokens !== null) {
          provider.recordedTokens = (provider.recordedTokens ?? 0) + tokens;
        }
        if (row.cost_source === 'measured' && typeof row.cost_usd === 'number') {
          provider.measuredCostUsd = (provider.measuredCostUsd ?? 0) + row.cost_usd;
        } else if (row.cost_source === 'estimated' && typeof row.cost_usd === 'number') {
          provider.estimatedCostUsd = (provider.estimatedCostUsd ?? 0) + row.cost_usd;
        } else if (row.cost_source === 'zero_mock') {
          provider.zeroMockMeasurements += 1;
        } else {
          provider.unknownCostMeasurements += 1;
        }
        providerModels.set(providerKey, provider);

        const run = runs.get(row.run_id) ?? {
          runId: row.run_id,
          measurementCount: 0,
          recordedTokens: null,
          measuredCostUsd: null,
          estimatedCostUsd: null
        };
        run.measurementCount += 1;
        if (tokens !== null) {
          run.recordedTokens = (run.recordedTokens ?? 0) + tokens;
        }
        if (row.cost_source === 'measured' && typeof row.cost_usd === 'number') {
          run.measuredCostUsd = (run.measuredCostUsd ?? 0) + row.cost_usd;
        } else if (row.cost_source === 'estimated' && typeof row.cost_usd === 'number') {
          run.estimatedCostUsd = (run.estimatedCostUsd ?? 0) + row.cost_usd;
        }
        runs.set(row.run_id, run);
      }

      const unavailableReason = filtered.length === 0
        ? 'No usage measurements are recorded for this scope.'
        : unknownCostMeasurements > 0
          ? 'Some model calls have no recorded cost; unknown values are not treated as zero.'
          : 'Recorded zero-mock measurements are not external billing charges.';

      return {
        scope,
        measurementCount: filtered.length,
        recordedTokens,
        measuredCostUsd,
        estimatedCostUsd,
        zeroMockMeasurements,
        unknownCostMeasurements,
        byProviderModel: [...providerModels.values()].sort((left, right) =>
          left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model)
        ),
        byRun: [...runs.values()].sort((left, right) => left.runId.localeCompare(right.runId)),
        unavailableReason
      };
  }

  // ---------------------------------------------------------------------------
  // Durable action idempotency & crash-window reconciliation
  // ---------------------------------------------------------------------------

  getActionEntry(idempotencyKey: string): ActionLedgerEntry | undefined {
    const row = this.db
      .prepare('SELECT * FROM action_idempotency WHERE idempotency_key = ?')
      .get(idempotencyKey) as
      | {
          idempotency_key: string;
          action_kind: string;
          target_id: string;
          status: ActionLedgerStatus;
          result_json: string | null;
          external_ref: string | null;
          attempts: number;
          last_error: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      idempotencyKey: row.idempotency_key,
      actionKind: row.action_kind,
      targetId: row.target_id,
      status: row.status,
      resultJson: row.result_json,
      externalRef: row.external_ref,
      attempts: row.attempts,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  /**
   * Claims an irreversible side-effect slot BEFORE invoking an external service.
   *
   * Returns:
   * - `{ decision: 'execute' }` when newly claimed or explicitly retryable
   * - `{ decision: 'already_completed', entry }` when previously completed (never re-run!)
   * - `{ decision: 'needs_reconciliation', entry }` when a prior attempt crashed in flight
   *   (`started` or `failed_unknown_external`) so the caller MUST query the external service
   *   rather than blindly duplicating the side effect!
   */
  claimAction(input: {
    idempotencyKey: string;
    actionKind: string;
    targetId: string;
  }):
    | { decision: 'execute'; entry: ActionLedgerEntry }
    | { decision: 'already_completed'; entry: ActionLedgerEntry }
    | { decision: 'needs_reconciliation'; entry: ActionLedgerEntry } {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getActionEntry(input.idempotencyKey);
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO action_idempotency (idempotency_key, action_kind, target_id, status, attempts, created_at, updated_at)
             VALUES (?, ?, ?, 'started', 1, ?, ?)`
          )
          .run(input.idempotencyKey, input.actionKind, input.targetId, now, now);
        const created = this.getActionEntry(input.idempotencyKey)!;
        this.db.exec('COMMIT');
        return { decision: 'execute', entry: created };
      }

      if (existing.status === 'completed') {
        this.db.exec('COMMIT');
        return { decision: 'already_completed', entry: existing };
      }

      if (existing.status === 'failed_retryable') {
        this.db
          .prepare(
            `UPDATE action_idempotency
             SET status = 'started', attempts = attempts + 1, updated_at = ?
             WHERE idempotency_key = ?`
          )
          .run(now, input.idempotencyKey);
        const updated = this.getActionEntry(input.idempotencyKey)!;
        this.db.exec('COMMIT');
        return { decision: 'execute', entry: updated };
      }

      // Prior run stopped while 'started' or 'failed_unknown_external': DO NOT blindly retry.
      this.db.exec('COMMIT');
      return { decision: 'needs_reconciliation', entry: existing };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  completeAction(idempotencyKey: string, result: unknown, externalRef?: string): void {
    this.db
      .prepare(
        `UPDATE action_idempotency
         SET status = 'completed', result_json = ?, external_ref = ?, last_error = NULL, updated_at = ?
         WHERE idempotency_key = ?`
      )
      .run(JSON.stringify(result), externalRef ?? null, new Date().toISOString(), idempotencyKey);
  }

  markActionUnknownExternal(idempotencyKey: string, errorMessage: string): void {
    this.db
      .prepare(
        `UPDATE action_idempotency
         SET status = 'failed_unknown_external', last_error = ?, updated_at = ?
         WHERE idempotency_key = ?`
      )
      .run(errorMessage, new Date().toISOString(), idempotencyKey);
  }

  markActionRetryableFailure(idempotencyKey: string, errorMessage: string): void {
    this.db
      .prepare(
        `UPDATE action_idempotency
         SET status = 'failed_retryable', last_error = ?, updated_at = ?
         WHERE idempotency_key = ?`
      )
      .run(errorMessage, new Date().toISOString(), idempotencyKey);
  }

  /**
   * Executes an external side effect safely using claim -> execute -> complete,
   * with explicit reconciliation when recovering from a crash between external
   * acceptance and local DB commit.
   */
  async executeOnce<T>(input: {
    idempotencyKey: string;
    actionKind: string;
    targetId: string;
    perform: () => Promise<{ result: T; externalRef?: string }>;
    reconcile?: () => Promise<{ found: true; result: T; externalRef?: string } | { found: false }>;
    isDefinitePreAcceptFailure?: (err: unknown) => boolean;
  }): Promise<{ result: T; deduplicated: boolean; reconciled: boolean }> {
    const claim = this.claimAction({
      idempotencyKey: input.idempotencyKey,
      actionKind: input.actionKind,
      targetId: input.targetId
    });

    if (claim.decision === 'already_completed') {
      return {
        result: JSON.parse(claim.entry.resultJson || 'null') as T,
        deduplicated: true,
        reconciled: false
      };
    }

    if (claim.decision === 'needs_reconciliation') {
      if (!input.reconcile) {
        throw new Error(
          `Action "${input.idempotencyKey}" is in state "${claim.entry.status}" and requires reconciliation before retrying.`
        );
      }
      const check = await input.reconcile();
      if (check.found) {
        this.completeAction(input.idempotencyKey, check.result, check.externalRef);
        return { result: check.result, deduplicated: true, reconciled: true };
      }
      // Confirmed absent externally -> safe to retry once.
      this.markActionRetryableFailure(input.idempotencyKey, 'Reconciliation confirmed external absence.');
      const reClaim = this.claimAction({
        idempotencyKey: input.idempotencyKey,
        actionKind: input.actionKind,
        targetId: input.targetId
      });
      if (reClaim.decision !== 'execute') {
        throw new Error(`Unexpected state after reconciliation for "${input.idempotencyKey}".`);
      }
    }

    try {
      const outcome = await input.perform();
      this.completeAction(input.idempotencyKey, outcome.result, outcome.externalRef);
      return { result: outcome.result, deduplicated: false, reconciled: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (input.isDefinitePreAcceptFailure?.(err)) {
        this.markActionRetryableFailure(input.idempotencyKey, msg);
      } else {
        this.markActionUnknownExternal(input.idempotencyKey, msg);
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
