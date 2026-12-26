import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ManualSchedulerClock } from '../src/events';
import { MockModelProvider } from '../src/executor';
import { SandboxCalendarService } from '../src/integrations';
import { createRuntime, LocalRuntime } from '../src/index';

const registriesDir = path.resolve(__dirname, '../../registries');

async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out while flushing deterministic scheduler work.');
}

async function main(): Promise<void> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-stage3-demo-'));
  const clock = new ManualSchedulerClock('2027-03-01T12:00:00.000Z');
  const createLocalRuntime = (): LocalRuntime => createRuntime({
    mode: 'mock',
    dataDir,
    registriesDir,
    schedulerClock: clock,
    provider: new MockModelProvider(() => ({
      reasoningSummary: 'Completed by the local deterministic provider.',
      finalText: 'Local demonstration complete.'
    }))
  });
  let runtime: LocalRuntime | undefined;

  try {
    runtime = createLocalRuntime();
    runtime.workflow.seedProspect({
      id: 'stage3-qualified',
      companyId: 'company-stage3-qualified',
      companyName: 'Stage 3 Qualified Example',
      industry: 'SaaS',
      sizeBand: '5-10',
      contactName: 'Local Contact',
      contactRole: 'Engineering manager',
      sandboxEmail: 'qualified@sandbox.local',
      productId: 'halden-trail-delivery-harness',
      qualifiedForGoal: true
    });
    runtime.workflow.seedProspect({
      id: 'stage3-unqualified',
      companyId: 'company-stage3-unqualified',
      companyName: 'Stage 3 Unqualified Example',
      industry: 'SaaS',
      sizeBand: '5-10',
      contactName: 'Local Contact',
      contactRole: 'Engineering manager',
      sandboxEmail: 'unqualified@sandbox.local',
      productId: 'halden-trail-delivery-harness',
      qualifiedForGoal: false
    });
    const calendar = new SandboxCalendarService(runtime.database);
    calendar.book({
      prospectId: 'stage3-qualified',
      contactEmail: 'qualified@sandbox.local',
      slotIso: '2027-03-10T10:00:00.000Z',
      productId: 'halden-trail-delivery-harness',
      qualified: true
    });
    calendar.book({
      prospectId: 'stage3-unqualified',
      contactEmail: 'unqualified@sandbox.local',
      slotIso: '2027-03-11T10:00:00.000Z',
      productId: 'halden-trail-delivery-harness',
      qualified: false
    });

    runtime.workflow.events.enqueue({
      eventId: 'evt-stage3-recovery-demo',
      eventType: 'manual_trigger',
      logicalId: 'stage3-recovery-demo',
      payload: { prompt: 'Complete the recovered local event.' }
    });
    assert.equal(
      runtime.workflow.events.claimNextDue(clock.now().toISOString())?.status,
      'processing'
    );

    const scheduledFor = new Date(clock.now().getTime() + 60_000).toISOString();
    runtime.workflow.events.enqueue({
      eventId: 'evt-stage3-scheduled-demo',
      eventType: 'manual_trigger',
      logicalId: 'stage3-scheduled-demo',
      payload: { prompt: 'Complete the scheduled local event.' },
      scheduledFor
    });
    runtime.scheduler.start();
    clock.advanceTo(scheduledFor);
    await flushUntil(
      () => runtime?.workflow.events.getById('evt-stage3-scheduled-demo')?.status === 'completed'
    );
    const scheduledEventCompleted = runtime.workflow.events
      .getById('evt-stage3-scheduled-demo')?.status === 'completed';
    await runtime.close();

    runtime = createLocalRuntime();
    const recoveredInFlightEvents = runtime.workflow.recoveryStatus.recoveredInFlightEvents;
    assert.equal(recoveredInFlightEvents, 1);
    runtime.scheduler.start();
    await flushUntil(
      () => runtime?.workflow.events.getById('evt-stage3-recovery-demo')?.status === 'completed'
    );
    const recoveredEventCompleted = runtime.workflow.events
      .getById('evt-stage3-recovery-demo')?.status === 'completed';
    const status = runtime.getOperationalStatus();
    const persistedBookings = new SandboxCalendarService(runtime.database).listAll().length;

    assert.equal(scheduledEventCompleted, true);
    assert.equal(recoveredEventCompleted, true);
    assert.equal(persistedBookings, 2);
    assert.equal(status.qualifiedCallGoal.actual, 1);
    assert.equal(status.qualifiedCallGoal.remaining, 5);
    assert.equal(status.calendar.qualifiedProspectsBooked, 1);

    console.log(JSON.stringify({
      mode: 'local_mock',
      schedulerAdvancedWithManualClock: true,
      scheduledEventCompleted,
      recoveredInFlightEvents,
      recoveredEventCompleted,
      persistedBookings,
      calendarQualifiedProspects: status.calendar.qualifiedProspectsBooked,
      goal: status.qualifiedCallGoal,
      completedEvents: status.events.completed,
      externalServicesContacted: false
    }, null, 2));
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Stage 3 local demonstration failed: ${message}`);
  process.exitCode = 1;
});
