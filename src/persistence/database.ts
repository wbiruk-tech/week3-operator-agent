import fs from 'node:fs';
import path from 'node:path';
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
    `);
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
