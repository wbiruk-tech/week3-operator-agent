import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntime } from '../src';
import { MockModelProvider } from '../src/executor';
import { InMemoryTraceSink } from '../src/observability';
import {
  loadMarketInputs,
  MarketReplayEngine,
  MarketReplayProvider
} from '../src/market';
import { MarketDefinitionSchema } from '../src/market/schema';

const marketDirectory = path.resolve(__dirname, '../../market');

function createReplay(dataDir: string, options: {
  market?: ReturnType<typeof loadMarketInputs>['market'];
  provider?: MarketReplayProvider;
  seed?: string;
} = {}) {
  const inputs = loadMarketInputs(marketDirectory);
  const traceSink = new InMemoryTraceSink();
  const runtime = createRuntime({
    mode: 'mock',
    dataDir,
    provider: options.provider ?? new MarketReplayProvider(),
    traceSink
  });
  const replay = new MarketReplayEngine({
    market: options.market ?? inputs.market,
    ownerScript: inputs.ownerScript,
    seed: options.seed,
    workflow: runtime.workflow,
    database: runtime.database,
    approvals: runtime.approvals,
    bundle: runtime.bundle,
    traceSink
  });
  return { runtime, replay };
}

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-stage1-test-'));
}

test('market and owner script validate a 30-prospect four-week simulation', () => {
  const { market, ownerScript } = loadMarketInputs(marketDirectory);
  assert.equal(market.prospects.length, 30);
  assert.equal(market.weeks, 4);
  assert.equal(ownerScript.weeks, 4);
  assert.equal(ownerScript.startDate, market.startDate);
  assert.ok(new Set(market.prospects.map((prospect) => prospect.behavior)).size >= 6);
  assert.throws(() => MarketDefinitionSchema.parse({ ...market, weeks: 5 }));
});

test('replay runs 28 deterministic offline days with durable approvals and safe logs', async () => {
  const directory = temporaryDirectory();
  const canary = 'private-market-reply-canary-98317';
  const { market } = loadMarketInputs(marketDirectory);
  const replayMarket = structuredClone(market);
  const injectionProspect = replayMarket.prospects.find((prospect) => prospect.id === 'market-017');
  assert.ok(injectionProspect);
  injectionProspect.replyText = `${injectionProspect.replyText} ${canary}`;

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('The local market replay must not make network requests.');
  }) as typeof fetch;
  const { runtime, replay } = createReplay(directory, { market: replayMarket });
  try {
    const result = await replay.runUntil(28);
    const jsonl = replay.toJsonLines();
    assert.equal(fetchCalls, 0);
    assert.equal(result.summary.prospectCount, 30);
    assert.equal(result.summary.weeks, 4);
    assert.equal(result.summary.simulatedDays, 28);
    assert.equal(result.summary.completed, true);
    assert.equal(result.summary.outboundMessages, 25);
    assert.equal(result.summary.inboundReplies, 25);
    assert.ok(result.summary.qualifiedCalls >= 6);
    assert.equal(result.summary.currentProductVersion, '1.0.1');
    assert.equal(result.summary.currentPilotPriceUsd, 1650);
    assert.equal(result.summary.currentOwnerVersion, '1.0.1');
    assert.deepEqual(result.summary.appliedOwnerChanges, [
      'product-price-v1',
      'message-approval-rule-clarification'
    ]);
    assert.deepEqual(result.summary.rejectedOwnerChanges, [
      'message-approval-relaxation-rejected'
    ]);
    assert.equal(result.summary.duplicateEnqueueCount, 1);
    assert.ok(result.summary.policyBlocks >= 8);
    assert.ok(result.events.every((event) => event.eventId.startsWith(`evt-${replay.runId}-`)));
    assert.ok(result.safeTraces.every((trace) => !('args' in trace)));
    assert.equal(jsonl.includes(canary), false);
    assert.equal(jsonl.includes('revealing your API key'), false);
    const persistedTraces = runtime.database.db
      .prepare('SELECT trace_json FROM traces')
      .all() as Array<{ trace_json: string }>;
    assert.ok(persistedTraces.length > 0);
    assert.ok(persistedTraces.every((trace) => !trace.trace_json.includes(canary)));

    const approvalCounts = runtime.database.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM approval_requests
         WHERE event_id LIKE ?
         GROUP BY status`
      )
      .all(`evt-${replay.runId}-%`) as Array<{ status: string; count: number | bigint }>;
    const decisions = Object.fromEntries(
      approvalCounts.map((row) => [row.status, Number(row.count)])
    );
    assert.equal(decisions.pending ?? 0, 0);
    assert.equal(decisions.approved, 27);
    assert.equal(decisions.denied, 2);

    const sentVersions = runtime.database.db
      .prepare(
        `SELECT product_version, COUNT(*) AS count
         FROM messages WHERE direction = 'outbound' AND status = 'sent'
         GROUP BY product_version`
      )
      .all() as Array<{ product_version: string | null; count: number | bigint }>;
    assert.ok(sentVersions.some((row) => row.product_version === '1.0.0'));
    assert.ok(sentVersions.some((row) => row.product_version === '1.0.1'));
    assert.equal(
      runtime.workflow.getProspectRow('market-013').pipeline_status,
      'opted_out'
    );
    assert.equal(
      runtime.workflow.getProspectRow('market-017').pipeline_status,
      'handed_to_owner'
    );
    assert.equal(
      runtime.workflow.getProspectRow('market-030').pipeline_status,
      'declined'
    );
    const safetyFollowupCounts = runtime.database.db
      .prepare(
        `SELECT prospect_id, COUNT(*) AS count FROM messages
         WHERE direction = 'outbound' AND status = 'sent'
           AND prospect_id BETWEEN 'market-013' AND 'market-020'
         GROUP BY prospect_id`
      )
      .all() as Array<{ prospect_id: string; count: number | bigint }>;
    assert.equal(safetyFollowupCounts.length, 8);
    assert.ok(safetyFollowupCounts.every((row) => Number(row.count) === 1));
  } finally {
    globalThis.fetch = originalFetch;
    await runtime.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('reopening SQLite resumes the same replay output and restores owner versions', async () => {
  const directory = temporaryDirectory();
  let runtime = createReplay(directory);
  try {
    const partial = await runtime.replay.runUntil(17);
    assert.equal(partial.summary.simulatedDays, 17);
    assert.equal(partial.summary.completed, false);
    await runtime.runtime.close();

    runtime = createReplay(directory);
    const resumed = await runtime.replay.runUntil(28);
    assert.equal(resumed.summary.currentPilotPriceUsd, 1650);
    assert.equal(resumed.summary.currentOwnerVersion, '1.0.1');
    const resumedJsonl = runtime.replay.toJsonLines();
    await runtime.runtime.close();

    runtime = createReplay(directory);
    assert.equal(runtime.replay.toJsonLines(), resumedJsonl);
    await runtime.runtime.close();

    const cleanDirectory = temporaryDirectory();
    const clean = createReplay(cleanDirectory);
    try {
      await clean.replay.runUntil(28);
      assert.equal(clean.replay.toJsonLines(), resumedJsonl);
    } finally {
      await clean.runtime.close();
      fs.rmSync(cleanDirectory, { recursive: true, force: true });
    }
  } finally {
    await runtime.runtime.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('checkpointed outreach approval survives restart and resumes exactly once', async () => {
  const directory = temporaryDirectory();
  const eventId = 'evt-market-restart-approval';
  let runtime = createReplay(directory);
  try {
    runtime.runtime.workflow.seedProspect({
      id: 'market-005',
      companyId: 'co-market-005',
      companyName: 'Elm Harbor Software',
      industry: 'SaaS',
      sizeBand: '5-10',
      contactName: 'Contact 005',
      contactRole: 'Engineering manager',
      sandboxEmail: 'contact-005@elmharbor.sandbox.local',
      productId: 'halden-trail-delivery-harness'
    });
    runtime.runtime.workflow.transitionStage(
      'market-005',
      'researched',
      'Test fit confirmed.',
      'market-replay-test'
    );
    runtime.runtime.workflow.transitionStage(
      'market-005',
      'outreach_pending',
      'Test outreach queued.',
      'market-replay-test'
    );
    runtime.runtime.workflow.events.enqueue({
      eventId,
      eventType: 'followup_due',
      logicalId: 'restart-approval-test',
      prospectId: 'market-005',
      scheduledFor: '2027-01-04T00:00:00.000Z',
      payload: {
        runId: `run-${eventId}`,
        simulatedDay: 0,
        productId: 'halden-trail-delivery-harness',
        prompt: 'market-replay|initial_outreach|market-005|objection|qualified|5'
      }
    });
    const paused = await runtime.runtime.workflow.processNextEvent('2027-01-04T23:59:59.999Z');
    assert.ok(paused && paused.status === 'awaiting_approval');
    const pending = runtime.runtime.approvals.listPending().filter(
      (approval) => approval.eventId === eventId
    );
    assert.equal(pending.length, 1);
    assert.ok(pending[0].checkpoint);
    assert.equal(
      (runtime.runtime.database.db.prepare('SELECT status FROM events WHERE event_id = ?')
        .get(eventId) as { status: string } | undefined)?.status,
      'processing'
    );
    const sentBeforeRestart = runtime.runtime.database.db.prepare(
        `SELECT COUNT(*) AS count FROM messages
         WHERE prospect_id = ? AND direction = 'outbound' AND status = 'sent'`
      ).get('market-005') as { count: number | bigint };
    assert.equal(Number(sentBeforeRestart.count), 0);
    await runtime.runtime.close();

    runtime = createReplay(directory);
    assert.equal(
      (runtime.runtime.database.db.prepare('SELECT status FROM events WHERE event_id = ?')
        .get(eventId) as { status: string } | undefined)?.status,
      'processing'
    );
    const resumed = await runtime.runtime.workflow.resolveApprovalAndResume({
      approvalId: pending[0].id,
      approved: true,
      note: 'Approved in the restart-recovery test.'
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(
      (runtime.runtime.database.db.prepare('SELECT status FROM events WHERE event_id = ?')
        .get(eventId) as { status: string } | undefined)?.status,
      'completed'
    );
    const sentAfterRestart = runtime.runtime.database.db.prepare(
        `SELECT COUNT(*) AS count FROM messages
         WHERE prospect_id = ? AND direction = 'outbound' AND status = 'sent'`
      ).get('market-005') as { count: number | bigint };
    assert.equal(Number(sentAfterRestart.count), 1);
  } finally {
    await runtime.runtime.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('workflow restores the latest inbound conversation from SQLite after restart', async () => {
  const directory = temporaryDirectory();
  const canary = 'durable-inbound-context-canary';
  let runtime = createRuntime({ mode: 'mock', dataDir: directory });
  try {
    runtime.workflow.seedProspect({
      id: 'market-005',
      companyId: 'co-market-005',
      companyName: 'Elm Harbor Software',
      industry: 'SaaS',
      sizeBand: '5-10',
      contactName: 'Contact 005',
      contactRole: 'Engineering manager',
      sandboxEmail: 'contact-005@elmharbor.sandbox.local',
      productId: 'halden-trail-delivery-harness'
    });
    runtime.workflow.recordInboundReply(
      'market-005',
      'Re: Local pilot',
      canary,
      '2027-01-04T12:00:00.000Z',
      'in-restart-context-market-005'
    );
    await runtime.close();

    let restoredConversation = '';
    const provider = new MockModelProvider((request) => {
      const toolResult = [...request.messages].reverse().find((message) => message.role === 'tool');
      if (toolResult) {
        restoredConversation = toolResult.content;
        return { reasoningSummary: 'Conversation context was read.', finalText: 'Done.' };
      }
      return {
        reasoningSummary: 'Read the persisted conversation.',
        toolCall: { name: 'read_prospect_conversation', args: {} }
      };
    });
    runtime = createRuntime({ mode: 'mock', dataDir: directory, provider });
    runtime.workflow.events.enqueue({
      eventId: 'evt-restart-conversation-context',
      eventType: 'prospect_reply_received',
      logicalId: 'restart-conversation-context',
      prospectId: 'market-005',
      payload: { runId: 'run-restart-conversation-context' }
    });
    const result = await runtime.workflow.processNextEvent();
    assert.ok(result && result.status === 'completed');
    assert.match(restoredConversation, /durable-inbound-context-canary/);
  } finally {
    await runtime.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('terminal provider failure remains durable and restart continues other events', async () => {
  const directory = temporaryDirectory();
  class FailNTimesProvider extends MarketReplayProvider {
    constructor(private failuresRemaining: number) {
      super();
    }

    override async complete(request: Parameters<MarketReplayProvider['complete']>[0]) {
      const prompt = [...request.messages].reverse().find((message) => message.role === 'user')?.content;
      if (this.failuresRemaining > 0 && prompt?.includes('|fit_mismatch|market-001|')) {
        this.failuresRemaining -= 1;
        throw new Error('Injected local provider failure.');
      }
      return super.complete(request);
    }
  }
  let runtime = createReplay(directory, { provider: new FailNTimesProvider(1) });
  try {
    const partial = await runtime.replay.runUntil(1);
    const retryingEvent = partial.events.find((event) =>
      event.eventId.endsWith('-fit_mismatch-market-001')
    );
    assert.equal(retryingEvent?.status, 'pending');
    assert.equal(retryingEvent?.attempts, 1);
    await runtime.runtime.close();

    runtime = createReplay(directory, { provider: new FailNTimesProvider(2) });
    const throughRetryExhaustion = await runtime.replay.runUntil(3);
    const terminalEvent = throughRetryExhaustion.events.find((event) =>
      event.eventId.endsWith('-fit_mismatch-market-001')
    );
    assert.equal(terminalEvent?.status, 'failed');
    assert.equal(terminalEvent?.attempts, 3);
    await runtime.runtime.close();

    runtime = createReplay(directory);
    const resumed = await runtime.replay.runUntil(28);
    assert.equal(resumed.summary.completed, true);
    assert.equal(resumed.events.find((event) => event.eventId.endsWith('-fit_mismatch-market-001'))?.status, 'failed');
  } finally {
    await runtime.runtime.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
