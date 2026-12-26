import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MockModelProvider } from '../src/executor';
import { TraceEvent } from '../src/observability';
import { createRuntime, LocalRuntime } from '../src/index';

const REGISTRIES_DIR = path.resolve(__dirname, '../../registries');

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-owner-controls-'));
}

function seedProspect(runtime: LocalRuntime, id: string): void {
  runtime.workflow.seedProspect({
    id,
    companyId: `company-${id}`,
    contactName: `Contact ${id}`,
    contactRole: 'Engineering manager',
    companyName: `Company ${id}`,
    industry: 'SaaS',
    sizeBand: '5-10',
    sandboxEmail: `${id}@sandbox.local`,
    productId: 'halden-trail-delivery-harness',
    qualifiedForGoal: true
  });
}

test('owner approval list and inspect expose a redacted safe view and persist decisions', async () => {
  const dataDir = temporaryDirectory();
  let runtime: LocalRuntime | undefined;
  const provider = new MockModelProvider((request) => {
    if (request.turn === 1) {
      return {
        reasoningSummary: 'Request explicit owner approval.',
        toolCall: {
          name: 'send_sandbox_message',
          args: {
            logicalId: 'owner-control-safe-send',
            subject: 'Pilot introduction',
            body: 'SENSITIVE-CANARY-BODY'
          }
        }
      };
    }
    return { reasoningSummary: 'Approval handling complete.', finalText: 'Done.' };
  });
  try {
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    seedProspect(runtime, 'approval-owner');
    runtime.workflow.events.enqueue({
      eventId: 'evt-owner-approval',
      eventType: 'prospect_reply_received',
      logicalId: 'owner-approval',
      prospectId: 'approval-owner',
      payload: { prompt: 'Please send the introduction.', productId: 'halden-trail-delivery-harness' }
    });
    const paused = await runtime.workflow.processNextEvent();
    assert.equal(paused && paused.status, 'awaiting_approval');

    const pending = runtime.listPendingApprovals();
    assert.equal(pending.length, 1);
    const inspected = runtime.inspectApproval(pending[0].id);
    assert.equal(inspected.requestedAction, 'send_sandbox_message');
    assert.equal(inspected.requestingAgent, 'conversation');
    assert.equal(JSON.stringify(inspected).includes('SENSITIVE-CANARY-BODY'), false);
    assert.equal('checkpoint' in inspected, false);

    await runtime.close();
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    const restored = runtime.listPendingApprovals();
    assert.equal(restored.length, 1);
    const approved = await runtime.approveApproval(restored[0].id, 'Owner approved locally.');
    assert.equal(approved.approval.status, 'approved');
    assert.equal(approved.approval.approvingOwner, 'alex-rivera');
    assert.equal(approved.approval.decidedAt !== null, true);

    await runtime.close();
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    assert.equal(runtime.inspectApproval(restored[0].id).status, 'approved');
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('owner approval decisions reject unauthorized, invalid, and duplicate decisions', async () => {
  const dataDir = temporaryDirectory();
  let runtime: LocalRuntime | undefined;
  const provider = new MockModelProvider((request) => {
    if (request.turn === 1) {
      return {
        reasoningSummary: 'Request owner approval.',
        toolCall: {
          name: 'send_sandbox_message',
          args: { logicalId: 'owner-control-invalid-send', subject: 'Hello', body: 'Message body' }
        }
      };
    }
    return { reasoningSummary: 'Done.', finalText: 'Done.' };
  });
  try {
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    seedProspect(runtime, 'approval-security');
    runtime.workflow.events.enqueue({
      eventId: 'evt-approval-security',
      eventType: 'prospect_reply_received',
      logicalId: 'approval-security',
      prospectId: 'approval-security',
      payload: { prompt: 'Please send.', productId: 'halden-trail-delivery-harness' }
    });
    await runtime.workflow.processNextEvent();
    const approval = runtime.listPendingApprovals()[0];
    assert.ok(approval);

    await assert.rejects(
      runtime.workflow.resolveApprovalAndResume({
        approvalId: approval.id,
        approved: true,
        decidingOwnerId: 'unauthorized-user'
      }),
      /Unauthorized approval decision/
    );
    assert.equal(runtime.inspectApproval(approval.id).status, 'pending');

    assert.throws(
      () => runtime!.inspectApproval('apr-does-not-exist'),
      /Approval not found/
    );

    const denied = await runtime.rejectApproval(approval.id, 'Owner denied locally.');
    assert.equal(denied.approval.status, 'denied');
    assert.equal(denied.approval.approvingOwner, 'alex-rivera');

    await runtime.close();
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    const result = await runtime.workflow.resolveApprovalAndResume({
      approvalId: approval.id,
      approved: true,
      decidingOwnerId: 'alex-rivera'
    });
    assert.equal(result.status, 'approval_denied');
    assert.match(result.reason, /denied/i);
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('kill switch pause survives restart, preserves queued work, and resume permits eligible work', async () => {
  const dataDir = temporaryDirectory();
  let runtime: LocalRuntime | undefined;
  let providerCalls = 0;
  const provider = new MockModelProvider(() => {
    providerCalls += 1;
    return { reasoningSummary: 'Local completion.', finalText: 'Done.' };
  });
  try {
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    runtime.workflow.events.enqueue({
      eventId: 'evt-kill-pause',
      eventType: 'manual_trigger',
      logicalId: 'kill-pause',
      payload: { prompt: 'This work must remain durable.' }
    });
    runtime.pause('Owner maintenance pause.');
    assert.equal(runtime.killSwitch.isEngaged(), true);
    assert.equal(await runtime.workflow.processNextEvent(), false);
    assert.equal(runtime.workflow.events.getById('evt-kill-pause')?.status, 'pending');
    assert.equal(providerCalls, 0);

    await runtime.close();
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    assert.equal(runtime.killSwitch.isEngaged(), true);
    assert.equal(await runtime.workflow.processNextEvent(), false);
    assert.equal(runtime.workflow.events.getById('evt-kill-pause')?.status, 'pending');
    assert.equal(providerCalls, 0);

    runtime.resume();
    assert.equal(runtime.killSwitch.isEngaged(), false);
    const resumed = await runtime.workflow.processNextEvent();
    assert.ok(resumed && resumed.status === 'completed');
    assert.equal(runtime.workflow.events.getById('evt-kill-pause')?.status, 'completed');
    assert.equal(providerCalls, 1);
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('approval decisions are not resumed while paused and do not bypass the approval', async () => {
  const dataDir = temporaryDirectory();
  let runtime: LocalRuntime | undefined;
  let toolCalls = 0;
  const provider = new MockModelProvider((request) => {
    if (request.turn === 1) {
      return {
        reasoningSummary: 'Request owner approval.',
        toolCall: {
          name: 'send_sandbox_message',
          args: { logicalId: 'paused-approval-send', subject: 'Hello', body: 'Message' }
        }
      };
    }
    return { reasoningSummary: 'Done.', finalText: 'Done.' };
  });
  try {
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider
    });
    seedProspect(runtime, 'approval-paused');
    runtime.workflow.events.enqueue({
      eventId: 'evt-approval-paused',
      eventType: 'prospect_reply_received',
      logicalId: 'approval-paused',
      prospectId: 'approval-paused',
      payload: { prompt: 'Please send.', productId: 'halden-trail-delivery-harness' }
    });
    await runtime.workflow.processNextEvent();
    const approval = runtime.listPendingApprovals()[0];
    runtime.pause('Pause before approval execution.');

    const decided = await runtime.approveApproval(approval.id, 'Approved but paused.');
    assert.equal(decided.approval.status, 'approved');
    assert.equal(decided.result && (decided.result as { status: string }).status, 'stopped_by_kill_switch');
    assert.equal(toolCalls, 0);
    assert.equal(runtime.workflow.events.getById('evt-approval-paused')?.status, 'processing');

    runtime.resume();
    const finalized = runtime.inspectApproval(approval.id);
    assert.equal(finalized.status, 'approved');
    assert.equal(finalized.finalActionResult, 'stopped_by_kill_switch');
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('goal report separates qualified from unqualified bookings and usage reports remain honest', async () => {
  const dataDir = temporaryDirectory();
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir: REGISTRIES_DIR,
      provider: new MockModelProvider(() => ({
        reasoningSummary: 'Local mock usage.',
        finalText: 'Done.'
      }))
    });
    seedProspect(runtime, 'goal-qualified');
    seedProspect(runtime, 'goal-unqualified');

    runtime.database.db
      .prepare(
        `INSERT INTO sandbox_calendar_bookings (
          id, prospect_id, contact_email, slot_iso, product_id, notes, qualified, created_at
        ) VALUES (?, ?, ?, ?, ?, '', ?, ?)`
      )
      .run(
        'cal-owner-qualified',
        'goal-qualified',
        'goal-qualified@sandbox.local',
        '2027-03-10T10:00:00.000Z',
        'halden-trail-delivery-harness',
        1,
        '2027-03-01T00:00:00.000Z'
      );
    runtime.database.db
      .prepare(
        `INSERT INTO sandbox_calendar_bookings (
          id, prospect_id, contact_email, slot_iso, product_id, notes, qualified, created_at
        ) VALUES (?, ?, ?, ?, ?, '', ?, ?)`
      )
      .run(
        'cal-owner-unqualified',
        'goal-unqualified',
        'goal-unqualified@sandbox.local',
        '2027-03-11T10:00:00.000Z',
        'halden-trail-delivery-harness',
        0,
        '2027-03-01T00:00:00.000Z'
      );

    const goal = runtime.getOwnerGoalReport();
    assert.equal(goal.totalCalendarBookings, 2);
    assert.equal(goal.qualifiedBookings, 1);
    assert.equal(goal.unqualifiedBookings, 1);
    assert.equal(goal.achievedCalls, 1);
    assert.equal(goal.remainingCalls, 5);

    const trace: TraceEvent = {
      runId: 'operational-owner-control-test',
      eventId: 'evt-owner-control-usage',
      timestamp: '2027-03-01T00:00:00.000Z',
      agentId: 'lead-operator',
      agentVersion: '1.0',
      trigger: 'manual',
      contextSources: [],
      contextTokensEstimated: 0,
      model: 'local-model',
      provider: 'mock',
      usage: null,
      costUsd: 0,
      costSource: 'zero_mock',
      proposedAction: null,
      policyResult: null,
      approvalDecision: null,
      toolResult: null,
      reasoningSummary: 'Local mock usage.',
      outcome: 'completed'
    };
    runtime.database.recordTrace(trace);
    const usage = runtime.getUsageCostReport('operational');
    assert.equal(usage.measurementCount, 1);
    assert.equal(usage.recordedTokens, null);
    assert.equal(usage.measuredCostUsd, null);
    assert.equal(usage.estimatedCostUsd, null);
    assert.equal(usage.zeroMockMeasurements, 1);
    assert.match(usage.unavailableReason, /zero-mock|No usage/);

    const replayUsage = runtime.getUsageCostReport('replay');
    assert.equal(replayUsage.measurementCount, 0);
    assert.match(replayUsage.unavailableReason, /No usage measurements/);
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
