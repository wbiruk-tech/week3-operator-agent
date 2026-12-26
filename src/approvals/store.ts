import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { RunCheckpoint } from '../executor';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export type ApprovalStatus = 'pending' | 'approved' | 'denied';

export interface ApprovalRecord {
  id: string;
  runId: string;
  eventId: string;
  requestedAction: string;
  requestingAgent: string;
  prospectId: string | null;
  productId: string | null;
  reason: string;
  evidenceSummary: string;
  ownerRuleVersion: string;
  status: ApprovalStatus;
  approvingOwner: string | null;
  decisionNote: string | null;
  checkpoint: RunCheckpoint | null;
  finalActionResult: string | null;
  createdAt: string;
  decidedAt: string | null;
  updatedAt: string;
}

export interface CreateApprovalInput {
  id?: string;
  runId: string;
  eventId: string;
  requestedAction: string;
  requestingAgent: string;
  prospectId?: string;
  productId?: string;
  reason: string;
  evidenceSummary?: string;
  ownerRuleVersion: string;
  checkpoint?: RunCheckpoint;
}

interface ApprovalRow {
  id: string;
  run_id: string;
  event_id: string;
  requested_action: string;
  requesting_agent: string;
  prospect_id: string | null;
  product_id: string | null;
  reason: string;
  evidence_summary: string;
  owner_rule_version: string;
  status: ApprovalStatus;
  approving_owner: string | null;
  decision_note: string | null;
  checkpoint_json: string | null;
  final_action_result: string | null;
  created_at: string;
  decided_at: string | null;
  updated_at: string;
}

function mapRow(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    runId: row.run_id,
    eventId: row.event_id,
    requestedAction: row.requested_action,
    requestingAgent: row.requesting_agent,
    prospectId: row.prospect_id,
    productId: row.product_id,
    reason: row.reason,
    evidenceSummary: row.evidence_summary,
    ownerRuleVersion: row.owner_rule_version,
    status: row.status,
    approvingOwner: row.approving_owner,
    decisionNote: row.decision_note,
    checkpoint: row.checkpoint_json ? (JSON.parse(row.checkpoint_json) as RunCheckpoint) : null,
    finalActionResult: row.final_action_result,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    updatedAt: row.updated_at
  };
}

/**
 * Durable SQLite-backed owner approval queue (`node:sqlite`).
 * Stage 5 extends this same database with memory, events, pipeline, and checkpoints.
 *
 * Guarantees:
 * - Pending approvals and serialized RunCheckpoints survive process close/reopen.
 * - Decisions are atomic and irreversible once finalized (prevents double approval).
 */
export class SqlApprovalStore {
  private readonly db: DatabaseSyncType;

  constructor(private readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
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
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approval_requests(status);
      CREATE INDEX IF NOT EXISTS idx_approvals_run ON approval_requests(run_id);
    `);
  }

  enqueue(input: CreateApprovalInput): ApprovalRecord {
    const existingPending = this.db
      .prepare(
        `SELECT * FROM approval_requests
         WHERE run_id = ? AND requested_action = ? AND status = 'pending'
         ORDER BY created_at ASC LIMIT 1`
      )
      .get(input.runId, input.requestedAction) as ApprovalRow | undefined;
    if (existingPending) return mapRow(existingPending);

    const id = input.id ?? `apr-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO approval_requests (
          id, run_id, event_id, requested_action, requesting_agent,
          prospect_id, product_id, reason, evidence_summary, owner_rule_version,
          status, checkpoint_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
      .run(
        id,
        input.runId,
        input.eventId,
        input.requestedAction,
        input.requestingAgent,
        input.prospectId ?? null,
        input.productId ?? null,
        input.reason,
        input.evidenceSummary ?? '',
        input.ownerRuleVersion,
        input.checkpoint ? JSON.stringify(input.checkpoint) : null,
        now,
        now
      );
    return this.getById(id)!;
  }

  getById(id: string): ApprovalRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM approval_requests WHERE id = ?')
      .get(id) as ApprovalRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  listPending(): ApprovalRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM approval_requests WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as unknown as ApprovalRow[];
    return rows.map(mapRow);
  }

  decide(id: string, decision: { approved: boolean; approvingOwner: string; note?: string }): ApprovalRecord {
    const now = new Date().toISOString();
    const newStatus: ApprovalStatus = decision.approved ? 'approved' : 'denied';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getById(id);
      if (!existing) {
        throw new Error(`Approval request not found: ${id}`);
      }
      if (existing.status !== 'pending') {
        throw new Error(`Approval request "${id}" is already finalized with status "${existing.status}".`);
      }
      this.db
        .prepare(
          `UPDATE approval_requests
           SET status = ?, approving_owner = ?, decision_note = ?, decided_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`
        )
        .run(newStatus, decision.approvingOwner, decision.note ?? null, now, now, id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getById(id)!;
  }

  recordFinalResult(id: string, resultSummary: string): ApprovalRecord {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE approval_requests SET final_action_result = ?, updated_at = ? WHERE id = ?')
      .run(resultSummary, now, id);
    return this.getById(id)!;
  }

  close(): void {
    this.db.close();
  }
}
