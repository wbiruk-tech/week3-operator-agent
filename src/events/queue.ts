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

export interface EventQueueStatus {
  pending: number;
  due: number;
  processing: number;
  completed: number;
  failed: number;
  retriesPending: number;
  retryAttempts: number;
  failedAfterRetry: number;
  nextScheduledEvent: {
    eventType: string;
    scheduledFor: string;
    attempts: number;
  } | null;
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
  private readonly listeners = new Set<() => void>();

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
    const scheduledDate = input.scheduledFor === undefined
      ? new Date(now)
      : new Date(input.scheduledFor);
    if (!Number.isFinite(scheduledDate.getTime())) {
      throw new Error('Event scheduledFor must be a valid date.');
    }
    const scheduledFor = scheduledDate.toISOString();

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

    this.notifyListeners();
    return { event: this.getById(eventId)!, duplicate: false };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) listener();
  }

  getOperationalStatus(nowIso: string): EventQueueStatus {
    const row = this.opDb.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'pending' AND scheduled_for <= ? THEN 1 ELSE 0 END) AS due,
           SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'pending' AND attempts > 0 THEN 1 ELSE 0 END) AS retries_pending,
           SUM(CASE WHEN attempts > 1 THEN attempts - 1 ELSE 0 END) AS retry_attempts,
           SUM(CASE WHEN status = 'failed' AND attempts > 1 THEN 1 ELSE 0 END) AS failed_after_retry
         FROM events`
      )
      .get(nowIso) as Record<string, number | bigint | null>;
    const next = this.opDb.db
      .prepare(
        `SELECT event_type, scheduled_for, attempts
         FROM events
         WHERE status = 'pending'
         ORDER BY scheduled_for ASC, created_at ASC, event_id ASC
         LIMIT 1`
      )
      .get() as { event_type: string; scheduled_for: string; attempts: number } | undefined;
    const count = (value: number | bigint | null | undefined): number => Number(value ?? 0);

    return {
      pending: count(row.pending),
      due: count(row.due),
      processing: count(row.processing),
      completed: count(row.completed),
      failed: count(row.failed),
      retriesPending: count(row.retries_pending),
      retryAttempts: count(row.retry_attempts),
      failedAfterRetry: count(row.failed_after_retry),
      nextScheduledEvent: next
        ? {
            eventType: next.event_type,
            scheduledFor: next.scheduled_for,
            attempts: next.attempts
          }
        : null
    };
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
           ORDER BY scheduled_for ASC, created_at ASC, event_id ASC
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

  resetToPending(eventId: string, errorMessage: string): void {
    this.opDb.db
      .prepare(
        `UPDATE events
         SET status = 'pending', last_error = ?, updated_at = ?
         WHERE event_id = ? AND status = 'processing'`
      )
      .run(errorMessage, new Date().toISOString(), eventId);
  }

  retryOrFail(input: {
    eventId: string;
    errorMessage: string;
    retryAt: string;
    maxAttempts: number;
  }): 'scheduled' | 'failed' {
    if (!Number.isInteger(input.maxAttempts) || input.maxAttempts < 1) {
      throw new Error('maxAttempts must be a positive integer.');
    }
    const retryDate = new Date(input.retryAt);
    if (!Number.isFinite(retryDate.getTime())) {
      throw new Error('retryAt must be a valid date.');
    }

    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const event = this.getById(input.eventId);
      if (!event || event.status !== 'processing') {
        throw new Error('Only a processing event can be retried.');
      }
      const status = event.attempts >= input.maxAttempts ? 'failed' : 'pending';
      this.opDb.db
        .prepare(
          `UPDATE events
           SET status = ?, scheduled_for = ?, last_error = ?, updated_at = ?
           WHERE event_id = ? AND status = 'processing'`
        )
        .run(status, retryDate.toISOString(), input.errorMessage, new Date().toISOString(), input.eventId);
      this.opDb.db.exec('COMMIT');
      if (status === 'pending') this.notifyListeners();
      return status === 'pending' ? 'scheduled' : 'failed';
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Crash recovery: resets orphaned `processing` events back to `pending` so they
   * resume cleanly after restart. Their `idempotency_key` stays unchanged.
     /**
   * Crash recovery:
   * - Reset ordinary in-flight events to pending.
   * - Preserve events paused at a pending, checkpointed owner approval.
   *
   * This prevents a restart from rerunning an action while its approval
   * is still awaiting the owner's decision.
   */
  recoverInFlight(): number {
    const now = new Date().toISOString();

    const res = this.opDb.db
      .prepare(`
        UPDATE events
        SET status = 'pending', updated_at = ?
        WHERE status = 'processing'
          AND NOT EXISTS (
            SELECT 1
            FROM approval_requests approvals
            WHERE approvals.event_id = events.event_id
              AND approvals.checkpoint_json IS NOT NULL
          )
      `)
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
