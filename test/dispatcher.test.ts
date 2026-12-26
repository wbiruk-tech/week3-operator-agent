import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { OperatorWorkflow } from '../src/agents';
import { KillSwitch, SqlApprovalStore } from '../src/approvals';
import {
  MockModelProvider,
  ModelCompletion,
  ModelProvider,
  ModelRequest
} from '../src/executor';
import {
  FactoryDeliveryClient,
  SandboxCalendarService,
  SandboxDeliveryTransport,
  SandboxMailService
} from '../src/integrations';
import { InMemoryTraceSink } from '../src/observability';
import { OperatorDatabase } from '../src/persistence';
import { loadRegistryBundle } from '../src/registries';

function createWorkflow(dbPath = ':memory:', provider?: ModelProvider) {
  const opDb = new OperatorDatabase(dbPath);
  const approvals = new SqlApprovalStore(dbPath);
  const bundle = loadRegistryBundle(path.resolve(__dirname, '../../registries'));
  const modelProvider = provider ?? new MockModelProvider(() => ({
    reasoningSummary: 'Test',
    finalText: 'Done'
  }));

  const workflow = new OperatorWorkflow({
    bundle,
    opDb,
    approvals,
    killSwitch: new KillSwitch(dbPath === ':memory:' ? ':memory:' : path.join(path.dirname(dbPath), 'KILL_SWITCH')),
    provider: modelProvider,
    traceSink: new InMemoryTraceSink(),
    mail: new SandboxMailService(opDb),
    calendar: new SandboxCalendarService(),
    deliveryClient: new FactoryDeliveryClient(opDb, new SandboxDeliveryTransport())
  });
  return { workflow, opDb, approvals };
}

test('dispatcher: durable event lifecycle claims and completes internally', async () => {
  const { workflow, opDb, approvals } = createWorkflow();
  try {
    const { event } = workflow.events.enqueue({
      eventType: 'manual_trigger',
      logicalId: 'test-1',
      payload: { prompt: 'Hello' }
    });

    const result = await workflow.processNextEvent(new Date().toISOString());
    assert.equal(result && result.status, 'completed');
    assert.equal(workflow.events.getById(event.eventId)?.status, 'completed');
  } finally {
    approvals.close();
    opDb.close();
  }
});

test('dispatcher: unknown event types fail without routing to Lead Operator', async () => {
  const provider = new MockModelProvider(() => ({
    reasoningSummary: 'This must not run',
    finalText: 'unexpected'
  }));
  const { workflow, opDb, approvals } = createWorkflow(':memory:', provider);
  try {
    const { event } = workflow.events.enqueue({
      eventType: 'not_a_registered_event',
      logicalId: 'unknown-1',
      payload: { prompt: 'Hello' }
    });

    const result = await workflow.processNextEvent(new Date().toISOString());
    assert.equal(result, false);
    assert.equal(workflow.events.getById(event.eventId)?.status, 'failed');
    assert.equal(provider.calls, 0);
  } finally {
    approvals.close();
    opDb.close();
  }
});

test('dispatcher: graceful shutdown prevents new claims', async () => {
  const { workflow, opDb, approvals } = createWorkflow();
  try {
    workflow.events.enqueue({
      eventType: 'manual_trigger',
      logicalId: 'shutdown-test',
      payload: { prompt: 'Hello' }
    });

    await workflow.shutdown();
    const processed = await workflow.processNextEvent(new Date().toISOString());
    assert.equal(processed, false, 'Should not process after shutdown');
  } finally {
    approvals.close();
    opDb.close();
  }
});

test('dispatcher: graceful shutdown waits for in-flight event', async () => {
  let enteredResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  let releaseResolve!: () => void;
  const release = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let calls = 0;

  const slowProvider: ModelProvider = {
    name: 'mock',
    async complete(request: ModelRequest): Promise<ModelCompletion> {
      calls += 1;
      enteredResolve();
      await release;
      return {
        provider: 'mock',
        model: request.agent.modelConfig.model,
        reasoningSummary: 'Completed after release',
        finalText: 'Done',
        usage: null,
        costUsd: 0,
        costSource: 'zero_mock'
      };
    }
  };

  const { workflow, opDb, approvals } = createWorkflow(':memory:', slowProvider);
  try {
    const { event } = workflow.events.enqueue({
      eventType: 'manual_trigger',
      logicalId: 'slow-test',
      payload: { prompt: 'Hello' }
    });

    const processing = workflow.processNextEvent(new Date().toISOString());
    await entered;

    const shutdown = workflow.shutdown();
    let shutdownSettled = false;
    void shutdown.then(() => {
      shutdownSettled = true;
    });
    await Promise.resolve();
    assert.equal(shutdownSettled, false, 'Shutdown must wait for active processing');

    releaseResolve();
    await processing;
    await shutdown;
    assert.equal(calls, 1);
    assert.equal(workflow.events.getById(event.eventId)?.status, 'completed');
  } finally {
    approvals.close();
    opDb.close();
  }
});

test('persistence: approval-paused event and approval survive restart', async () => {
  const dbFile = path.join(os.tmpdir(), `w3-restart-${crypto.randomUUID()}.db`);
  const provider = new MockModelProvider((request) => {
    if (request.turn === 1) {
      return {
        reasoningSummary: 'Requesting owner approval before external send.',
        toolCall: {
          name: 'send_sandbox_message',
          args: { logicalId: 'restart-send', subject: 'Hello', body: 'Hello' }
        }
      };
    }
    return { reasoningSummary: 'Finished', finalText: 'Done' };
  });

  try {
    const first = createWorkflow(dbFile, provider);
    first.workflow.seedProspect({
      id: 'p-restart',
      companyId: 'co-restart',
      companyName: 'Restart Ltd',
      industry: 'SaaS',
      sizeBand: '10-20',
      contactName: 'Taylor',
      contactRole: 'CTO',
      sandboxEmail: 'taylor@restart.sandbox.local',
      productId: 'halden-trail-delivery-harness'
    });
    const { event } = first.workflow.events.enqueue({
      eventType: 'prospect_reply_received',
      prospectId: 'p-restart',
      logicalId: 'restart-approval',
      payload: { prompt: 'Send the sandbox introduction.', productId: 'halden-trail-delivery-harness' }
    });

    const paused = await first.workflow.processNextEvent(new Date().toISOString());
    assert.equal(paused && paused.status, 'awaiting_approval');

    const pending = first.approvals.listPending();
    assert.equal(pending.length, 1, 'A real durable approval must be created');
    assert.equal(pending[0].eventId, event.eventId);
    assert.equal(pending[0].checkpoint?.pendingToolCall.name, 'send_sandbox_message');
    assert.equal(first.workflow.events.getById(event.eventId)?.status, 'processing');

    first.approvals.close();
    first.opDb.close();

    const second = createWorkflow(dbFile);
    try {
      assert.equal(second.approvals.listPending().length, 1);
      assert.equal(second.workflow.events.getById(event.eventId)?.status, 'processing');
      assert.equal(second.workflow.events.recoverInFlight(), 0,
        'Restart recovery must preserve a processing event paused on owner approval');
    } finally {
      second.approvals.close();
      second.opDb.close();
    }
  } finally {
    if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);
  }
});

test('dispatcher: finalized approval is not rerun after restart', async () => {
  const dbFile = path.join(os.tmpdir(), `w3-retry-${crypto.randomUUID()}.db`);
  let calls = 0;
  const provider = new MockModelProvider((request) => {
    calls += 1;
    if (request.turn === 1) {
      return {
        reasoningSummary: 'Request send approval.',
        toolCall: {
          name: 'send_sandbox_message',
          args: { logicalId: 'retry-send', subject: 'Hello', body: 'Hello' }
        }
      };
    }
    return { reasoningSummary: 'Finished', finalText: 'Done' };
  });

  try {
    const first = createWorkflow(dbFile, provider);
    first.workflow.seedProspect({
      id: 'p-retry',
      companyId: 'co-retry',
      companyName: 'Retry Ltd',
      industry: 'SaaS',
      sizeBand: '10-20',
      contactName: 'Sam',
      contactRole: 'CTO',
      sandboxEmail: 'sam@retry.sandbox.local',
      productId: 'halden-trail-delivery-harness'
    });
    first.workflow.events.enqueue({
      eventType: 'prospect_reply_received',
      prospectId: 'p-retry',
      logicalId: 'retry-approval',
      payload: { prompt: 'Send the sandbox introduction.', productId: 'halden-trail-delivery-harness' }
    });

    await first.workflow.processNextEvent(new Date().toISOString());
    const pending = first.approvals.listPending()[0];
    assert.ok(pending);

    first.approvals.decide(pending.id, {
      approved: true,
      approvingOwner: 'alex-rivera',
      note: 'Approved, then crash before resume'
    });
    const callsAtCrash = calls;
    first.approvals.close();
    first.opDb.close();

    const second = createWorkflow(dbFile);
    try {
      const result = await second.workflow.resolveApprovalAndResume({
        approvalId: pending.id,
        approved: true
      });
      assert.equal(result.status, 'indeterminate');
      assert.match(result.reason, /Reconcile the external action/i);

      const finalized = second.approvals.getById(pending.id);
      assert.equal(finalized?.status, 'approved');
      assert.equal(finalized?.finalActionResult, null);

      const repeated = await second.workflow.resolveApprovalAndResume({
        approvalId: pending.id,
        approved: true
      });
      assert.equal(repeated.status, 'indeterminate');
      assert.equal(calls, callsAtCrash, 'Restart must not replay or resume an already finalized approval');
    } finally {
      second.approvals.close();
      second.opDb.close();
    }
  } finally {
    if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);
  }
});
