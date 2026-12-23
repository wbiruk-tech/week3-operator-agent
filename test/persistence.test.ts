import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqlApprovalStore } from '../src/approvals';
import { DurableEventQueue } from '../src/events';
import { MemoryScopeAccessError, ProtectedMemoryError, ScopedMemoryStore } from '../src/memory';
import { deriveIdempotencyKey, OperatorDatabase } from '../src/persistence';
import { loadRegistryBundle } from '../src/registries';

const ROOT = path.resolve(__dirname, '../..');
const REGISTRIES_DIR = path.join(ROOT, 'registries');

function seedProspect(opDb: OperatorDatabase, id = 'p-acme'): void {
  const now = '2026-12-23T22:00:00Z';
  opDb.db
    .prepare(
      `INSERT OR IGNORE INTO companies (id, name, industry, size_band, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run('co-acme', 'Acme Labs', 'Software', '10-25', now);
  opDb.db
    .prepare(
      `INSERT OR IGNORE INTO prospects (id, company_id, contact_name, contact_role, sandbox_email, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(id, 'co-acme', 'Pat Chen', 'CTO', 'pat@acme.sandbox.local', now);
}

test('idempotency: canonical key derivation is stable across normalization and distinct per logical action', () => {
  const k1 = deriveIdempotencyKey({
    namespace: 'Pilot',
    actionKind: 'Submit_Order',
    targetId: 'p-acme',
    logicalId: 'week1-order-1',
    version: '1.0.0'
  });
  const k2 = deriveIdempotencyKey({
    namespace: '  pilot ',
    actionKind: 'submit_order',
    targetId: ' p-acme ',
    logicalId: 'week1-order-1',
    version: '1.0.0'
  });
  const k3 = deriveIdempotencyKey({
    namespace: 'pilot',
    actionKind: 'submit_order',
    targetId: 'p-acme',
    logicalId: 'week1-order-2',
    version: '1.0.0'
  });

  assert.equal(k1, k2);
  assert.match(k1, /^idk:v1:submit_order:[a-f0-9]{24}$/);
  assert.notEqual(k1, k3);
});

test('memory: permanent opt-out cannot be forgotten or cleared, and survives restart', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-mem-'));
  const dbPath = path.join(tmpDir, 'operator.db');
  try {
    const db1 = new OperatorDatabase(dbPath);
    seedProspect(db1, 'p-optout');
    const mem1 = new ScopedMemoryStore(db1);

    const written = mem1.write({
      scope: 'prospect',
      subjectId: 'p-optout',
      key: 'opt_out',
      value: { optedOut: true, quote: 'Please leave us alone.' },
      source: 'inbound_message:msg-9',
      timestamp: '2026-12-23T22:00:00Z'
    });
    assert.equal(written.entry.protected, true);

    // Mirror onto prospects table
    const pRow = db1.db
      .prepare('SELECT opted_out FROM prospects WHERE id = ?')
      .get('p-optout') as { opted_out: number };
    assert.equal(pRow.opted_out, 1);

    // Forget MUST refuse permanent opt-out
    assert.throws(
      () => mem1.forget(written.entry.id, 'GDPR cleanup attempt'),
      ProtectedMemoryError
    );

    // Replace with optedOut: false MUST refuse
    assert.throws(
      () =>
        mem1.replace({
          oldEntryId: written.entry.id,
          newValue: { optedOut: false },
          source: 'manual_override'
        }),
      ProtectedMemoryError
    );

    db1.close();

    // Restart: reopen DB and verify opt-out is still active and protected
    const db2 = new OperatorDatabase(dbPath);
    const mem2 = new ScopedMemoryStore(db2);
    const prot = mem2.getProtectedForProspect('p-optout');
    assert.equal(prot.length, 1);
    assert.equal(prot[0].key, 'opt_out');
    assert.equal(prot[0].forgottenAt, null);
    db2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('memory: deduplication, supersede lineage, forget non-protected, scoped access, and weekly snapshot', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-mem2-'));
  const dbPath = path.join(tmpDir, 'operator.db');
  try {
    const bundle = loadRegistryBundle(REGISTRIES_DIR);
    const research = bundle.agents.get('research')!;
    const db = new OperatorDatabase(dbPath);
    seedProspect(db, 'p-beta');
    const mem = new ScopedMemoryStore(db);

    // Deduplication
    const first = mem.write({
      scope: 'prospect',
      subjectId: 'p-beta',
      key: 'team_size',
      value: 12,
      source: 'profile',
      agent: research
    });
    const dup = mem.write({
      scope: 'prospect',
      subjectId: 'p-beta',
      key: 'team_size',
      value: 12,
      source: 'profile',
      agent: research
    });
    assert.equal(first.deduplicated, false);
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.entry.id, first.entry.id);

    // Scoped access: research cannot write or read `work` scope
    assert.throws(
      () =>
        mem.write({
          scope: 'work',
          subjectId: 'sys',
          key: 'timer',
          value: 't1',
          source: 'test',
          agent: research
        }),
      MemoryScopeAccessError
    );
    assert.throws(() => mem.listActive({ scope: 'work', agent: research }), MemoryScopeAccessError);

    // Replace/supersede keeps lineage
    const updated = mem.replace({
      oldEntryId: first.entry.id,
      newValue: 18,
      source: 'reply:msg-2',
      agent: research
    });
    assert.equal(updated.supersedesId, first.entry.id);
    assert.equal(mem.getById(first.entry.id)?.replacedById, updated.id);
    const active = mem.listActive({ scope: 'prospect', subjectId: 'p-beta', agent: research });
    assert.equal(active.length, 1);
    assert.equal(active[0].value, 18);

    // Non-protected forget succeeds
    const note = mem.write({
      scope: 'prospect',
      subjectId: 'p-beta',
      key: 'misc_note',
      value: 'Prefers Tuesday calls',
      source: 'call_note'
    });
    const forgotten = mem.forget(note.entry.id, 'Requested removal');
    assert.ok(forgotten.forgottenAt);
    assert.equal(
      mem.listActive({ scope: 'prospect', subjectId: 'p-beta' }).some((e) => e.id === note.entry.id),
      false
    );

    // Weekly snapshot export
    const snapPath = mem.exportWeeklySnapshot(1, path.join(tmpDir, 'weekly'));
    const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
    assert.equal(snap.week, 1);
    assert.equal(snap.counts.active, 1);
    assert.equal(snap.counts.replaced, 1);
    assert.equal(snap.counts.forgotten, 1);
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('recovery: handles all 5 crash windows without duplicate external side effects', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-rec-'));
  const dbPath = path.join(tmpDir, 'operator.db');
  try {
    // External sandbox ledger simulating downstream delivery/mail service
    const externalAccepted = new Map<string, { ref: string; count: number }>();
    const sendExternal = async (key: string) => {
      const prev = externalAccepted.get(key);
      if (prev) {
        prev.count += 1;
        return { ref: prev.ref };
      }
      const ref = `ext-${externalAccepted.size + 1}`;
      externalAccepted.set(key, { ref, count: 1 });
      return { ref };
    };

    // 1. Crash BEFORE action: pending event persists across restart
    const db1 = new OperatorDatabase(dbPath);
    const q1 = new DurableEventQueue(db1);
    const e1 = q1.enqueue({
      eventType: 'prospect_reply_received',
      prospectId: 'p-1',
      logicalId: 'reply-1',
      payload: { text: 'Interested' },
      scheduledFor: '2026-12-23T22:00:00Z'
    });
    const dupEvent = q1.enqueue({
      eventType: 'prospect_reply_received',
      prospectId: 'p-1',
      logicalId: 'reply-1',
      payload: { text: 'Interested' },
      scheduledFor: '2026-12-23T22:00:00Z'
    });
    assert.equal(e1.duplicate, false);
    assert.equal(dupEvent.duplicate, true);

    // 2. Crash DURING action: event stuck in 'processing'
    const e2 = q1.enqueue({
      eventType: 'followup_due',
      prospectId: 'p-2',
      logicalId: 'fu-1',
      payload: {},
      scheduledFor: '2026-12-23T22:00:00Z'
    });
    const claimedMidCrash = q1.claimNextDue('2026-12-23T22:01:00Z');
    assert.equal(claimedMidCrash?.eventId, e1.event.eventId);

    // 3. Crash AFTER external accepted, BEFORE local DB commit:
    const pilotKey = deriveIdempotencyKey({
      namespace: 'delivery',
      actionKind: 'submit_pilot_order',
      targetId: 'p-3',
      logicalId: 'pilot-ord-1'
    });
    const claimBeforeCrash = db1.claimAction({
      idempotencyKey: pilotKey,
      actionKind: 'submit_pilot_order',
      targetId: 'p-3'
    });
    assert.equal(claimBeforeCrash.decision, 'execute');
    const ext = await sendExternal(pilotKey); // external accepted!
    // Simulated process crash BEFORE db1.completeAction()!

    // 4. Crash DURING specialist handoff (saved checkpoint)
    db1.saveCheckpoint({
      runId: 'run-handoff-1',
      eventId: e2.event.eventId,
      agentId: 'conversation',
      agentVersion: '1.0.0',
      trigger: 'prospect_reply_received',
      prospectId: 'p-2',
      turn: 2,
      messages: [{ role: 'user', content: 'Hi' }],
      contextSources: ['owner_rules'],
      contextTokensEstimated: 100,
      pendingToolCall: { name: 'send_sandbox_message', args: { body: 'Reply' } },
      policyResult: { tier: 'wait_for_owner', reason: 'R06' },
      accumulatedCostUsd: 0,
      savedAt: '2026-12-23T22:00:00Z'
    });

    // 5. Crash WHILE awaiting owner approval (shared SQLite DB with SqlApprovalStore)
    const apr1 = new SqlApprovalStore(dbPath);
    const pendingRec = apr1.enqueue({
      runId: 'run-handoff-1',
      eventId: e2.event.eventId,
      requestedAction: 'send_sandbox_message',
      requestingAgent: 'conversation',
      prospectId: 'p-2',
      reason: 'R06',
      ownerRuleVersion: '1.0.0'
    });
    apr1.close();
    db1.close();

    // --- RESTART ---
    const db2 = new OperatorDatabase(dbPath);
    const q2 = new DurableEventQueue(db2);
    const apr2 = new SqlApprovalStore(dbPath);

    // Recover window 2 (processing -> pending)
    assert.equal(q2.recoverInFlight(), 1);
    const reClaimed = q2.claimNextDue('2026-12-23T22:02:00Z');
    assert.equal(reClaimed?.eventId, e1.event.eventId);
    assert.equal(reClaimed?.attempts, 2);
    q2.markCompleted(reClaimed!.eventId);

    // Recover window 3 (reconcile external accepted -> NO duplicate submit!)
    const reconciled = await db2.executeOnce({
      idempotencyKey: pilotKey,
      actionKind: 'submit_pilot_order',
      targetId: 'p-3',
      perform: async () => {
        const res = await sendExternal(pilotKey);
        return { result: { externalRef: res.ref }, externalRef: res.ref };
      },
      reconcile: async () => {
        const found = externalAccepted.get(pilotKey);
        return found
          ? { found: true, result: { externalRef: found.ref }, externalRef: found.ref }
          : { found: false };
      }
    });
    assert.equal(reconciled.reconciled, true);
    assert.equal(reconciled.deduplicated, true);
    assert.equal(externalAccepted.get(pilotKey)?.ref, ext.ref);
    assert.equal(externalAccepted.get(pilotKey)?.count, 1, 'External side effect must happen ONCE');

    // Subsequent replay after completion is also deduplicated immediately
    const replay = await db2.executeOnce({
      idempotencyKey: pilotKey,
      actionKind: 'submit_pilot_order',
      targetId: 'p-3',
      perform: async () => {
        const res = await sendExternal(pilotKey);
        return { result: { externalRef: res.ref }, externalRef: res.ref };
      }
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(externalAccepted.get(pilotKey)?.count, 1);

    // Window 4 checkpoint persisted
    const cp = db2.getCheckpoint('run-handoff-1');
    assert.equal(cp?.status, 'paused');
    assert.equal(cp?.checkpoint.turn, 2);

    // Window 5 approval still pending across restart
    const stillPending = apr2.listPending();
    assert.equal(stillPending.length, 1);
    assert.equal(stillPending[0].id, pendingRec.id);

    // Heartbeat quiet cycle vs stalled prospect deduplication
    assert.equal(q2.heartbeat('2026-12-23T22:05:00Z', []).length, 0);
    assert.equal(
      q2.heartbeat('2026-12-23T22:05:00Z', [{ prospectId: 'p-9', reason: 'stalled 5d', bucketKey: 'p-9:w1' }]).length,
      1
    );
    assert.equal(
      q2.heartbeat('2026-12-23T22:06:00Z', [{ prospectId: 'p-9', reason: 'stalled 5d', bucketKey: 'p-9:w1' }]).length,
      0
    );

    apr2.close();
    db2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
