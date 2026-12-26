import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MockModelProvider } from '../src/executor';
import { TraceEvent } from '../src/observability';
import { createRuntime, LocalRuntime } from '../src/index';

const registriesDir = path.resolve(__dirname, '../../registries');

function seedProspect(runtime: LocalRuntime): void {
  runtime.workflow.seedProspect({
    id: 'stage4-demo-prospect',
    companyId: 'stage4-demo-company',
    companyName: 'Stage 4 Demo Company',
    industry: 'SaaS',
    sizeBand: '5-10',
    contactName: 'Local Owner',
    contactRole: 'Engineering manager',
    sandboxEmail: 'owner-demo@sandbox.local',
    productId: 'halden-trail-delivery-harness',
    qualifiedForGoal: true
  });
}

async function main(): Promise<void> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-stage4-demo-'));
  let runtime: LocalRuntime | undefined;
  try {
    const provider = new MockModelProvider((request) => {
      if (request.turn === 1) {
        return {
          reasoningSummary: 'Create a local approval request.',
          toolCall: {
            name: 'send_sandbox_message',
            args: {
              logicalId: 'stage4-demo-send',
              subject: 'Local owner control demonstration',
              body: 'This body is not included in the demonstration report.'
            }
          }
        };
      }
      return { reasoningSummary: 'The approved local action completed.', finalText: 'Done.' };
    });
    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir,
      provider
    });
    seedProspect(runtime);
    runtime.workflow.events.enqueue({
      eventId: 'evt-stage4-approval-demo',
      eventType: 'prospect_reply_received',
      logicalId: 'stage4-approval-demo',
      prospectId: 'stage4-demo-prospect',
      payload: {
        prompt: 'Request a local sandbox send.',
        productId: 'halden-trail-delivery-harness'
      }
    });
    const awaiting = await runtime.workflow.processNextEvent();
    assert.equal(awaiting && awaiting.status, 'awaiting_approval');
    const approval = runtime.listPendingApprovals()[0];
    assert.ok(approval);
    const inspected = runtime.inspectApproval(approval.id);
    assert.equal(JSON.stringify(inspected).includes('This body is not included'), false);

    runtime.pause('Stage 4 local demonstration.');
    const pausedStatus = runtime.getOperationalStatus();
    const pausedKillState = runtime.killSwitch.status();
    const queuedBeforeResume = runtime.workflow.events.getById('evt-stage4-approval-demo')?.status;
    assert.equal(pausedKillState.engaged, true);
    await runtime.close();

    runtime = createRuntime({
      mode: 'mock',
      dataDir,
      registriesDir,
      provider
    });
    assert.equal(runtime.killSwitch.isEngaged(), true);
    const pausedAfterRestart = runtime.workflow.events
      .getById('evt-stage4-approval-demo')?.status;
    assert.equal(pausedAfterRestart, 'processing');

    runtime.resume();
    assert.equal(runtime.killSwitch.isEngaged(), false);

    runtime.database.db
      .prepare(
        `INSERT INTO sandbox_calendar_bookings (
          id, prospect_id, contact_email, slot_iso, product_id, notes, qualified, created_at
        ) VALUES (?, ?, ?, ?, ?, '', ?, ?)`
      )
      .run(
        'cal-stage4-qualified',
        'stage4-demo-prospect',
        'owner-demo@sandbox.local',
        '2027-03-10T10:00:00.000Z',
        'halden-trail-delivery-harness',
        1,
        '2027-03-01T00:00:00.000Z'
      );

    const trace: TraceEvent = {
      runId: 'operational-stage4-demo',
      eventId: 'evt-stage4-usage-demo',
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
      reasoningSummary: 'Local mock usage demonstration.',
      outcome: 'completed'
    };
    runtime.database.recordTrace(trace);

    const goal = runtime.getOwnerGoalReport();
    const usage = runtime.getUsageCostReport('operational');
    const approvalAfterRestart = runtime.inspectApproval(approval.id);

    console.log(JSON.stringify({
      mode: 'local_mock',
      approval: {
        id: approval.id,
        requestedAction: inspected.requestedAction,
        statusBeforePause: inspected.status,
        statusAfterRestart: approvalAfterRestart.status,
        sensitiveBodyIncludedInInspection: false
      },
      pause: {
        engagedBeforeRestart: pausedKillState.engaged,
        engagedAfterRestart: true,
        queuedEventBeforePause: queuedBeforeResume,
        queuedEventAfterRestart: pausedAfterRestart,
        explicitResumeCompleted: true
      },
      goal,
      usage: {
        measurementCount: usage.measurementCount,
        recordedTokens: usage.recordedTokens,
        measuredCostUsd: usage.measuredCostUsd,
        estimatedCostUsd: usage.estimatedCostUsd,
        zeroMockMeasurements: usage.zeroMockMeasurements,
        unavailableReason: usage.unavailableReason
      },
      externalServicesContacted: false
    }, null, 2));
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Stage 4 local demonstration failed: ${message}`);
  process.exitCode = 1;
});
