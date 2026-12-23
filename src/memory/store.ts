import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashPayload, OperatorDatabase } from '../persistence';
import { MemoryScope, ResolvedAgentRecord } from '../registries';

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  subjectId: string;
  key: string;
  value: unknown;
  source: string;
  protected: boolean;
  supersedesId: string | null;
  replacedById: string | null;
  forgottenAt: string | null;
  forgetReason: string | null;
  createdAt: string;
}

interface MemoryRow {
  id: string;
  scope: MemoryScope;
  subject_id: string;
  key: string;
  value_json: string;
  source: string;
  protected_flag: number;
  supersedes_id: string | null;
  replaced_by_id: string | null;
  forgotten_at: string | null;
  forget_reason: string | null;
  dedup_hash: string;
  created_at: string;
}

export class ProtectedMemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtectedMemoryError';
  }
}

export class MemoryScopeAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryScopeAccessError';
  }
}

const PERMANENT_OPT_OUT_KEYS = new Set(['opt_out', 'opt_outs']);

function mapRow(row: MemoryRow): MemoryEntry {
  return {
    id: row.id,
    scope: row.scope,
    subjectId: row.subject_id,
    key: row.key,
    value: JSON.parse(row.value_json),
    source: row.source,
    protected: row.protected_flag === 1,
    supersedesId: row.supersedes_id,
    replacedById: row.replaced_by_id,
    forgottenAt: row.forgotten_at,
    forgetReason: row.forget_reason,
    createdAt: row.created_at
  };
}

/**
 * Three-scope persistent memory store (`prospect`, `work`, `business`).
 *
 * Guarantees:
 * - Source attribution & timestamp on every entry.
 * - Deduplication of identical active entries.
 * - Supersede/replace preserves full lineage (`supersedesId` / `replacedById`).
 * - Forget-on-request marks entries forgotten while NEVER allowing removal of
 *   permanent opt-outs (`R03`) via generic forget calls.
 * - Agent-scoped read/write enforcement aligned with `agent.memoryScopes`.
 */
export class ScopedMemoryStore {
  constructor(private readonly opDb: OperatorDatabase) {}

  write(input: {
    scope: MemoryScope;
    subjectId: string;
    key: string;
    value: unknown;
    source: string;
    protected?: boolean;
    timestamp?: string;
    agent?: ResolvedAgentRecord;
  }): { entry: MemoryEntry; deduplicated: boolean } {
    if (input.agent && !input.agent.memoryScopes.write.includes(input.scope)) {
      throw new MemoryScopeAccessError(
        `Agent "${input.agent.id}" is not permitted to write memory scope "${input.scope}".`
      );
    }

    const isOptOutKey = PERMANENT_OPT_OUT_KEYS.has(input.key.trim().toLowerCase());
    const isProtected = input.protected === true || isOptOutKey || input.key.startsWith('commitment');
    const dedupHash = hashPayload({
      scope: input.scope,
      subjectId: input.subjectId,
      key: input.key,
      value: input.value
    });

    const existing = this.opDb.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE dedup_hash = ? AND replaced_by_id IS NULL AND forgotten_at IS NULL
         LIMIT 1`
      )
      .get(dedupHash) as MemoryRow | undefined;

    if (existing) {
      return { entry: mapRow(existing), deduplicated: true };
    }

    const id = `mem-${crypto.randomUUID()}`;
    const createdAt = input.timestamp ?? new Date().toISOString();
    this.opDb.db
      .prepare(
        `INSERT INTO memory_entries (
          id, scope, subject_id, key, value_json, source,
          protected_flag, dedup_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.scope,
        input.subjectId,
        input.key,
        JSON.stringify(input.value),
        input.source,
        isProtected ? 1 : 0,
        dedupHash,
        createdAt
      );

    // Mirror permanent opt-outs directly onto the prospects table when applicable
    if (isOptOutKey && input.scope === 'prospect') {
      const optOutFlag =
        typeof input.value === 'boolean'
          ? input.value
          : Boolean((input.value as { optedOut?: boolean } | null)?.optedOut ?? true);
      if (optOutFlag) {
        this.opDb.db
          .prepare(
            `UPDATE prospects
             SET opted_out = 1, opt_out_at = COALESCE(opt_out_at, ?), opt_out_reason = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(createdAt, input.source, createdAt, input.subjectId);
      }
    }

    return { entry: this.getById(id)!, deduplicated: false };
  }

  replace(input: {
    oldEntryId: string;
    newValue: unknown;
    source: string;
    timestamp?: string;
    agent?: ResolvedAgentRecord;
  }): MemoryEntry {
    const oldRow = this.opDb.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(input.oldEntryId) as MemoryRow | undefined;
    if (!oldRow) {
      throw new Error(`Memory entry not found: ${input.oldEntryId}`);
    }
    if (input.agent && !input.agent.memoryScopes.write.includes(oldRow.scope)) {
      throw new MemoryScopeAccessError(
        `Agent "${input.agent.id}" cannot replace memory in scope "${oldRow.scope}".`
      );
    }

    // Rule R03: a recorded opt-out can NEVER be silently replaced with opted_out=false.
    if (
      PERMANENT_OPT_OUT_KEYS.has(oldRow.key.trim().toLowerCase()) &&
      oldRow.protected_flag === 1
    ) {
      const triesDisable =
        input.newValue === false ||
        (typeof input.newValue === 'object' &&
          input.newValue !== null &&
          (input.newValue as { optedOut?: boolean }).optedOut === false);
      if (triesDisable) {
        throw new ProtectedMemoryError(
          `Permanent opt-out entry "${oldRow.id}" cannot be cleared by memory replacement (Rule R03).`
        );
      }
    }

    const newId = `mem-${crypto.randomUUID()}`;
    const createdAt = input.timestamp ?? new Date().toISOString();
    const dedupHash = hashPayload({
      scope: oldRow.scope,
      subjectId: oldRow.subject_id,
      key: oldRow.key,
      value: input.newValue
    });

    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      this.opDb.db
        .prepare(
          `INSERT INTO memory_entries (
            id, scope, subject_id, key, value_json, source,
            protected_flag, supersedes_id, dedup_hash, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId,
          oldRow.scope,
          oldRow.subject_id,
          oldRow.key,
          JSON.stringify(input.newValue),
          input.source,
          oldRow.protected_flag,
          oldRow.id,
          dedupHash,
          createdAt
        );
      this.opDb.db
        .prepare('UPDATE memory_entries SET replaced_by_id = ? WHERE id = ?')
        .run(newId, oldRow.id);
      this.opDb.db.exec('COMMIT');
    } catch (err) {
      this.opDb.db.exec('ROLLBACK');
      throw err;
    }

    return this.getById(newId)!;
  }

  /**
   * Marks an entry forgotten on request while keeping audit metadata.
   * Permanent opt-outs (Rule R03) ALWAYS reject forgetting with ProtectedMemoryError.
   */
  forget(id: string, reason: string): MemoryEntry {
    const row = this.opDb.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(id) as MemoryRow | undefined;
    if (!row) {
      throw new Error(`Memory entry not found: ${id}`);
    }
    if (PERMANENT_OPT_OUT_KEYS.has(row.key.trim().toLowerCase())) {
      throw new ProtectedMemoryError(
        `Opt-out entry "${id}" is permanent and cannot be forgotten (Rule R03).`
      );
    }
    const now = new Date().toISOString();
    this.opDb.db
      .prepare('UPDATE memory_entries SET forgotten_at = ?, forget_reason = ? WHERE id = ?')
      .run(now, reason, id);
    return this.getById(id)!;
  }

  getById(id: string): MemoryEntry | undefined {
    const row = this.opDb.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(id) as MemoryRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  listActive(filter: {
    scope: MemoryScope;
    subjectId?: string;
    agent?: ResolvedAgentRecord;
  }): MemoryEntry[] {
    if (filter.agent && !filter.agent.memoryScopes.read.includes(filter.scope)) {
      throw new MemoryScopeAccessError(
        `Agent "${filter.agent.id}" is not permitted to read memory scope "${filter.scope}".`
      );
    }

    if (filter.subjectId) {
      const rows = this.opDb.db
        .prepare(
          `SELECT * FROM memory_entries
           WHERE scope = ? AND subject_id = ? AND replaced_by_id IS NULL AND forgotten_at IS NULL
           ORDER BY created_at ASC`
        )
        .all(filter.scope, filter.subjectId) as unknown as MemoryRow[];
      return rows.map(mapRow);
    }

    const rows = this.opDb.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE scope = ? AND replaced_by_id IS NULL AND forgotten_at IS NULL
         ORDER BY created_at ASC`
      )
      .all(filter.scope) as unknown as MemoryRow[];
    return rows.map(mapRow);
  }

  getProtectedForProspect(prospectId: string): MemoryEntry[] {
    const rows = this.opDb.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE scope = 'prospect' AND subject_id = ? AND protected_flag = 1
           AND replaced_by_id IS NULL AND forgotten_at IS NULL
         ORDER BY created_at ASC`
      )
      .all(prospectId) as unknown as MemoryRow[];
    return rows.map(mapRow);
  }

  /** Exports a weekly memory snapshot JSON file matching the Saturday repo deliverable (`memory/weekly/`). */
  exportWeeklySnapshot(weekNumber: number, outputDir: string): string {
    fs.mkdirSync(outputDir, { recursive: true });
    const rows = this.opDb.db
      .prepare('SELECT * FROM memory_entries ORDER BY scope ASC, subject_id ASC, created_at ASC')
      .all() as unknown as MemoryRow[];
    const snapshot = {
      week: weekNumber,
      exportedAt: new Date().toISOString(),
      counts: {
        total: rows.length,
        active: rows.filter((r) => !r.replaced_by_id && !r.forgotten_at).length,
        replaced: rows.filter((r) => Boolean(r.replaced_by_id)).length,
        forgotten: rows.filter((r) => Boolean(r.forgotten_at)).length,
        protected: rows.filter((r) => r.protected_flag === 1 && !r.forgotten_at).length
      },
      entries: rows.map(mapRow)
    };
    const filePath = path.join(outputDir, `week-${weekNumber}.json`);
    fs.writeFileSync(filePath, JSON.stringify(snapshot, null, 2), 'utf8');
    return filePath;
  }
}
