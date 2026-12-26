import crypto from 'node:crypto';
import { deriveIdempotencyKey, OperatorDatabase } from '../persistence';

export type EventStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface QueuedEvent {
  eventId: string;
  idempotencyKey: string;
  eventType: string;
  prospectId: string | null;
  payload: Record<string, unknown>;
  status: EventStatus;
  attempts: number;
  scheduledFor: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface EventRow {
  event_id: string;
  idempotency_key: string;
  event_type: string;
  prospect_id: string | null;
  payload_json: string;
  status: EventStatus;
  attempts: number;
  scheduled_for: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function mapRow(row: EventRow): QueuedEvent {
  return {
    eventId: row.event_id,
    idempotencyKey: row.idempotency_key,
    eventType: row.event_type,
    prospectId: row.prospect_id,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    status: row.status,
    attempts: row.attempts,
    scheduledFor: row.scheduled_for,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Durable SQLite-backed event & schedule queue with idempotent ingestion,
 * atomic claiming, crash recovery, and heartbeat generation.
 */
export class DurableEventQueue {
  constructor(private readonly opDb: OperatorDatabase) {}

  enqueue(input: {
    eventId?: string;
    eventType: string;
    logicalId: string;
    prospectId?: string;
    payload: Record<string, unknown>;
    scheduledFor?: string;
  }): { event: QueuedEvent; duplicate: boolean } {
    const idempotencyKey = deriveIdempotencyKey({
      namespace: 'event',
      actionKind: input.eventType,
      targetId: input.prospectId ?? 'global',
      logicalId: input.logicalId
    });

    const existing = this.opDb.db
      .prepare('SELECT * FROM events WHERE idempotency_key = ?')
      .get(idempotencyKey) as EventRow | undefined;

    if (existing) {
      return { event: mapRow(existing), duplicate: true };
    }

    const eventId = input.eventId ?? `evt-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const scheduledFor = input.scheduledFor ?? now;

    this.opDb.db
      .prepare(
        `INSERT INTO events (
          event_id, idempotency_key, event_type, prospect_id, payload_json,
          status, attempts, scheduled_for, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`
      )
      .run(
        eventId,
        idempotencyKey,
        input.eventType,
        input.prospectId ?? null,
        JSON.stringify(input.payload),
        scheduledFor,
        now,
        now
      );

    return { event: this.getById(eventId)!, duplicate: false };
  }

  getById(eventId: string): QueuedEvent | undefined {
    const row = this.opDb.db
      .prepare('SELECT * FROM events WHERE event_id = ?')
      .get(eventId) as EventRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  claimNextDue(virtualNowIso: string): QueuedEvent | undefined {
    const now = new Date().toISOString();
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const next = this.opDb.db
        .prepare(
          `SELECT * FROM events
           WHERE status = 'pending' AND scheduled_for <= ?
           ORDER BY scheduled_for ASC, created_at ASC
           LIMIT 1`
        )
        .get(virtualNowIso) as EventRow | undefined;

      if (!next) {
        this.opDb.db.exec('COMMIT');
        return undefined;
      }

      this.opDb.db
        .prepare(
          `UPDATE events
           SET status = 'processing', attempts = attempts + 1, updated_at = ?
           WHERE event_id = ? AND status = 'pending'`
        )
        .run(now, next.event_id);

      const claimed = this.getById(next.event_id);
      this.opDb.db.exec('COMMIT');
      return claimed;
    } catch (err) {
      this.opDb.db.exec('ROLLBACK');
      throw err;
    }
  }

  markCompleted(eventId: string): void {
    this.opDb.db
      .prepare("UPDATE events SET status = 'completed', last_error = NULL, updated_at = ? WHERE event_id = ?")
      .run(new Date().toISOString(), eventId);
  }

  markFailed(eventId: string, errorMessage: string): void {
    this.opDb.db
      .prepare("UPDATE events SET status = 'failed', last_error = ?, updated_at = ? WHERE event_id = ?")
      .run(errorMessage, new Date().toISOString(), eventId);
  }

  /**
   * Crash recovery: resets orphaned `processing` events back to `pending` so they
   * resume cleanly after restart. Their `idempotency_key` stays unchanged.
   */
  recoverInFlight(): number {
    const now = new Date().toISOString();
    const res = this.opDb.db
      .prepare("UPDATE events SET status = 'pending', updated_at = ? WHERE status = 'processing'")
      .run(now);
    return Number(res.changes ?? 0);
  }

  /**
   * Heartbeat trigger (Core #8): checks pipeline and enqueues follow-up checks ONLY
   * for prospects that actually need attention. Quiet cycles enqueue zero events.
   */
  heartbeat(virtualNowIso: string, attentionItems: Array<{ prospectId: string; reason: string; bucketKey: string }>): QueuedEvent[] {
    const created: QueuedEvent[] = [];
    for (const item of attentionItems) {
      const res = this.enqueue({
        eventType: 'pipeline_heartbeat',
        prospectId: item.prospectId,
        logicalId: `hb:${item.bucketKey}`,
        payload: { reason: item.reason },
        scheduledFor: virtualNowIso
      });
      if (!res.duplicate) created.push(res.event);
    }
    return created;
  }
}
