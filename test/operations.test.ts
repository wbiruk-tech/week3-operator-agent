import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ManualSchedulerClock } from '../src/events';
import { ModelCompletion, ModelProvider, ModelRequest, MockModelProvider } from '../src/executor';
import { SandboxCalendarService } from '../src/integrations';
import { createRuntime, LocalRuntime } from '../src/index';

const REGISTRIES_DIR = path.resolve(__dirname, '../../registries');

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-operations-'));
}

async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail('Condition did not become true while flushing scheduled work.');
}

function createLocalRuntime(
  dataDir: string,
  clock: ManualSchedulerClock,
  provider: ModelProvider = new MockModelProvider(() => ({
    reasoningSummary: 'Completed by the local deterministic provider.',
    finalText: 'Local completion.'
  }))
): LocalRuntime {
  return createRuntime({
    mode: 'mock',
    dataDir,
    registriesDir: REGISTRIES_DIR,
    schedulerClock: clock,
    provider
  });
}

function seedProspect(
  runtime: LocalRuntime,
  id: string,
  qualifiedForGoal: boolean
): void {
  runtime.workflow.seedProspect({
    id,
    companyId: `company-${id}`,
    companyName: `Company ${id}`,
    industry: 'SaaS',
    sizeBand: '5-10',
    contactName: `Contact ${id}`,
    contactRole: 'Engineering manager',
    sandboxEmail: `${id}@sandbox.local`,
    productId: 'halden-trail-delivery-harness',
    qualifiedForGoal
  });
}

test('scheduler wakes at due time, preserves ordering, and leaves future events untouched', async () => {
  const dataDir = temporaryDirectory();
  const clock = new ManualSchedulerClock('2027-03-01T12:00:00.000Z');
  const prompts: string[] = [];
  const provider = new MockModelProvider((request) => {
    const userMessage = [...request.messages].reverse().find((message) => message.role === 'user');
    prompts.push(userMessage?.content ?? '');
    return { reasoningSummary: 'Scheduled local work.', finalText: 'Done.' };
  });
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createLocalRuntime(dataDir, clock, provider);
    runtime.scheduler.start();
    const firstDue = new Date(clock.now().getTime() + 1_000).toISOString();
    const lastDue = new Date(clock.now().getTime() + 2_000).toISOString();
    runtime.workflow.events.enqueue({
      eventId: 'evt-scheduled-first',
      eventType: 'manual_trigger',
      logicalId: 'scheduled-first',
      payload: { prompt: 'scheduled-first-prompt' },
      scheduledFor: firstDue
    });
    runtime.workflow.events.enqueue({
      eventId: 'evt-scheduled-second',
      eventType: 'manual_trigger',
      logicalId: 'scheduled-second',
      payload: { prompt: 'scheduled-second-prompt' },
      scheduledFor: firstDue
    });
    runtime.workflow.events.enqueue({
      eventId: 'evt-scheduled-last',
      eventType: 'manual_trigger',
      logicalId: 'scheduled-last',
      payload: { prompt: 'scheduled-last-prompt' },
      scheduledFor: lastDue
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(provider.calls, 0, 'Future work must not run early.');
    assert.equal(runtime.workflow.events.getById('evt-scheduled-first')?.status, 'pending');

    clock.advanceTo(firstDue);
    await flushUntil(() =>
      runtime?.workflow.events.getById('evt-scheduled-first')?.status === 'completed' &&
      runtime.workflow.events.getById('evt-scheduled-second')?.status === 'completed'
    );
    assert.equal(provider.calls, 2);
    assert.equal(runtime.workflow.events.getById('evt-scheduled-last')?.status, 'pending');
    assert.match(prompts[0] ?? '', /scheduled-first-prompt/);
    assert.match(prompts[1] ?? '', /scheduled-second-prompt/);

    clock.advanceTo(lastDue);
    await flushUntil(
      () => runtime?.workflow.events.getById('evt-scheduled-last')?.status === 'completed'
    );
    assert.equal(provider.calls, 3);
    assert.match(prompts[2] ?? '', /scheduled-last-prompt/);
    assert.equal(runtime.getOperationalStatus().events.completed, 3);
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('scheduler shutdown stops new claims and waits for active event processing', async () => {
  const dataDir = temporaryDirectory();
  const clock = new ManualSchedulerClock('2027-03-02T12:00:00.000Z');
  let releaseProvider!: () => void;
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let providerCalls = 0;
  const provider = {
    name: 'mock' as const,
    async complete(request: ModelRequest): Promise<ModelCompletion> {
      providerCalls += 1;
      markEntered();
      await new Promise<void>((resolve) => {
        releaseProvider = resolve;
      });
      return {
        provider: 'mock',
        model: request.agent.modelConfig.model,
        reasoningSummary: 'Finished the active event.',
        finalText: 'Done.',
        usage: null,
        costUsd: 0,
        costSource: 'zero_mock'
      };
    }
  };
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createLocalRuntime(dataDir, clock, provider);
    for (const eventId of ['evt-shutdown-active', 'evt-shutdown-pending']) {
      runtime.workflow.events.enqueue({
        eventId,
        eventType: 'manual_trigger',
        logicalId: eventId,
        payload: { prompt: eventId }
      });
    }

    runtime.scheduler.start();
    await entered;
    let stopped = false;
    const stopPromise = runtime.scheduler.stop().then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(stopped, false, 'Shutdown must wait for the active provider call.');
    assert.equal(runtime.workflow.events.getById('evt-shutdown-pending')?.status, 'pending');

    releaseProvider();
    await stopPromise;
    assert.equal(runtime.workflow.events.getById('evt-shutdown-active')?.status, 'completed');
    assert.equal(runtime.workflow.events.getById('evt-shutdown-pending')?.status, 'pending');
    assert.equal(providerCalls, 1, 'Shutdown must prevent another claim.');
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('restart recovers a claimed event and the scheduler completes it', async () => {
  const dataDir = temporaryDirectory();
  const clock = new ManualSchedulerClock('2027-03-03T12:00:00.000Z');
  let runtime = createLocalRuntime(dataDir, clock);
  try {
    runtime.workflow.events.enqueue({
      eventId: 'evt-crash-recovery',
      eventType: 'manual_trigger',
      logicalId: 'crash-recovery',
      payload: { prompt: 'recovered after restart' }
    });
    const claimed = runtime.workflow.events.claimNextDue(clock.now().toISOString());
    assert.equal(claimed?.status, 'processing');
    await runtime.close();

    runtime = createLocalRuntime(dataDir, clock);
    assert.equal(runtime.workflow.recoveryStatus.recoveredInFlightEvents, 1);
    assert.equal(runtime.workflow.events.getById('evt-crash-recovery')?.status, 'pending');
    runtime.scheduler.start();
    await flushUntil(
      () => runtime.workflow.events.getById('evt-crash-recovery')?.status === 'completed'
    );
    assert.equal(runtime.getOperationalStatus().events.completed, 1);
  } finally {
    await runtime.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('scheduler safely retries pre-side-effect provider errors and terminally fails after the limit', async () => {
  const dataDir = temporaryDirectory();
  const clock = new ManualSchedulerClock('2027-03-04T12:00:00.000Z');
  let calls = 0;
  const provider = new MockModelProvider(() => {
    calls += 1;
    if (calls === 1) throw new Error('Injected one-time local provider failure.');
    return { reasoningSummary: 'Recovered provider call.', finalText: 'Done.' };
  });
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createLocalRuntime(dataDir, clock, provider);
    runtime.workflow.events.enqueue({
      eventId: 'evt-retry-once',
      eventType: 'manual_trigger',
      logicalId: 'retry-once',
      payload: { prompt: 'retry before side effects' }
    });
    runtime.scheduler.start();
    await flushUntil(
      () => runtime?.workflow.events.getById('evt-retry-once')?.status === 'pending'
    );
    assert.equal(runtime.workflow.events.getById('evt-retry-once')?.attempts, 1);
    assert.equal(provider.calls, 1);

    clock.advanceBy(999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(provider.calls, 1, 'Retry must not run before its due time.');
    clock.advanceBy(1);
    await flushUntil(
      () => runtime?.workflow.events.getById('evt-retry-once')?.status === 'completed'
    );
    assert.equal(provider.calls, 2);
    assert.equal(runtime.getOperationalStatus().events.retryAttempts, 1);
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  const failureDir = temporaryDirectory();
  const failureClock = new ManualSchedulerClock('2027-03-05T12:00:00.000Z');
  const failingProvider = new MockModelProvider(() => {
    throw new Error('Injected repeated local provider failure.');
  });
  let failureRuntime: LocalRuntime | undefined;
  try {
    failureRuntime = createLocalRuntime(failureDir, failureClock, failingProvider);
    failureRuntime.workflow.events.enqueue({
      eventId: 'evt-retry-exhausted',
      eventType: 'manual_trigger',
      logicalId: 'retry-exhausted',
      payload: { prompt: 'retry exhaustion' }
    });
    failureRuntime.scheduler.start();
    await flushUntil(
      () => {
        const event = failureRuntime?.workflow.events.getById('evt-retry-exhausted');
        return event?.status === 'pending' && event.attempts === 1;
      }
    );
    failureClock.advanceBy(1_000);
    await flushUntil(
      () => {
        const event = failureRuntime?.workflow.events.getById('evt-retry-exhausted');
        return event?.status === 'pending' && event.attempts === 2;
      }
    );
    failureClock.advanceBy(2_000);
    await flushUntil(
      () => failureRuntime?.workflow.events.getById('evt-retry-exhausted')?.status === 'failed'
    );
    assert.equal(failingProvider.calls, 3);
    assert.equal(failureRuntime.workflow.events.getById('evt-retry-exhausted')?.attempts, 3);
    failureClock.advanceBy(60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(failingProvider.calls, 3, 'A terminal event must not be retried.');
  } finally {
    await failureRuntime?.close();
    fs.rmSync(failureDir, { recursive: true, force: true });
  }
});

test('calendar bookings persist, deduplicate equivalent slots, reject conflicts, and measure qualified calls', async () => {
  const dataDir = temporaryDirectory();
  const clock = new ManualSchedulerClock('2027-03-06T12:00:00.000Z');
  let runtime = createLocalRuntime(dataDir, clock);
  let calendar = new SandboxCalendarService(runtime.database);
  try {
    seedProspect(runtime, 'qualified-one', true);
    seedProspect(runtime, 'unqualified-one', false);
    seedProspect(runtime, 'qualified-two', true);

    const firstSlot = '2027-03-10T10:00:00.000Z';
    const firstBooking = calendar.book({
      prospectId: 'qualified-one',
      contactEmail: 'qualified-one@sandbox.local',
      slotIso: firstSlot,
      productId: 'halden-trail-delivery-harness',
      qualified: true
    });
    assert.equal(firstBooking.deduplicated, false);
    const duplicate = calendar.book({
      prospectId: 'qualified-one',
      contactEmail: 'qualified-one@sandbox.local',
      slotIso: '2027-03-10T05:00:00-05:00',
      productId: 'halden-trail-delivery-harness',
      qualified: true
    });
    assert.equal(duplicate.deduplicated, true);

    calendar.book({
      prospectId: 'qualified-one',
      contactEmail: 'qualified-one@sandbox.local',
      slotIso: '2027-03-11T10:00:00.000Z',
      productId: 'halden-trail-delivery-harness',
      qualified: true
    });
    assert.throws(
      () => calendar.book({
        prospectId: 'unqualified-one',
        contactEmail: 'unqualified-one@sandbox.local',
        slotIso: firstSlot,
        productId: 'halden-trail-delivery-harness',
        qualified: false
      }),
      /slot is unavailable/
    );
    calendar.book({
      prospectId: 'unqualified-one',
      contactEmail: 'unqualified-one@sandbox.local',
      slotIso: '2027-03-12T10:00:00.000Z',
      productId: 'halden-trail-delivery-harness',
      qualified: false
    });
    calendar.book({
      prospectId: 'qualified-two',
      contactEmail: 'qualified-two@sandbox.local',
      slotIso: '2027-03-13T10:00:00.000Z',
      productId: 'halden-trail-delivery-harness',
      qualified: true
    });
    assert.deepEqual(runtime.getOperationalStatus().calendar, {
      totalBookings: 4,
      uniqueProspectsBooked: 3,
      qualifiedProspectsBooked: 2
    });
    assert.deepEqual(runtime.workflow.getQualifiedCallGoalSnapshot(), {
      metric: 'qualified_calls_booked',
      target: 6,
      actual: 2,
      remaining: 4,
      achieved: false
    });
    await runtime.close();

    runtime = createLocalRuntime(dataDir, clock);
    calendar = new SandboxCalendarService(runtime.database);
    assert.equal(calendar.listAll().length, 4);
    assert.equal(runtime.getOperationalStatus().calendar.qualifiedProspectsBooked, 2);
    assert.equal(runtime.workflow.getQualifiedCallGoalSnapshot().actual, 2);
    assert.equal(
      calendar.book({
        prospectId: 'qualified-one',
        contactEmail: 'qualified-one@sandbox.local',
        slotIso: '2027-03-10T05:00:00-05:00',
        productId: 'halden-trail-delivery-harness',
        qualified: true
      }).deduplicated,
      true,
      'A booking retry after restart must reuse the durable booking.'
    );
    assert.equal(calendar.listAll().length, 4);

    for (let index = 3; index <= 6; index += 1) {
      const id = `qualified-${index}`;
      seedProspect(runtime, id, true);
      calendar.book({
        prospectId: id,
        contactEmail: `${id}@sandbox.local`,
        slotIso: `2027-03-${13 + index}T10:00:00.000Z`,
        productId: 'halden-trail-delivery-harness',
        qualified: true
      });
    }
    assert.deepEqual(runtime.workflow.getQualifiedCallGoalSnapshot(), {
      metric: 'qualified_calls_booked',
      target: 6,
      actual: 6,
      remaining: 0,
      achieved: true
    });
  } finally {
    await runtime.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workflow calendar tool marks qualified and unqualified bookings from prospect state', async () => {
  const dataDir = temporaryDirectory();
  const clock = new ManualSchedulerClock('2027-03-07T12:00:00.000Z');
  let bookingIndex = 0;
  const slots = [
    '2027-03-20T10:00:00.000Z',
    '2027-03-21T10:00:00.000Z'
  ];
  const provider = new MockModelProvider((request) => {
    if (request.agent.id === 'conversation' && request.turn === 1) {
      const slotIso = slots[bookingIndex++];
      assert.ok(slotIso);
      return {
        reasoningSummary: 'Book the agreed sandbox call.',
        toolCall: {
          name: 'book_sandbox_call',
          args: { slotIso }
        }
      };
    }
    return { reasoningSummary: 'Booking recorded.', finalText: 'Done.' };
  });
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createLocalRuntime(dataDir, clock, provider);
    seedProspect(runtime, 'workflow-qualified', true);
    seedProspect(runtime, 'workflow-unqualified', false);
    runtime.workflow.events.enqueue({
      eventId: 'evt-workflow-qualified',
      eventType: 'prospect_reply_received',
      logicalId: 'workflow-qualified',
      prospectId: 'workflow-qualified',
      payload: { prompt: 'The prospect agreed to a call.' }
    });
    runtime.workflow.events.enqueue({
      eventId: 'evt-workflow-unqualified',
      eventType: 'prospect_reply_received',
      logicalId: 'workflow-unqualified',
      prospectId: 'workflow-unqualified',
      payload: { prompt: 'The prospect agreed to a call.' }
    });

    const qualifiedResult = await runtime.workflow.processNextEvent(clock.now().toISOString());
    const unqualifiedResult = await runtime.workflow.processNextEvent(clock.now().toISOString());
    assert.ok(qualifiedResult && qualifiedResult.status === 'completed');
    assert.ok(unqualifiedResult && unqualifiedResult.status === 'completed');
    const bookings = new SandboxCalendarService(runtime.database).listAll();
    assert.deepEqual(
      bookings.sort((left, right) => left.prospectId.localeCompare(right.prospectId))
        .map((booking) => booking.qualified),
      [true, false]
    );
    assert.deepEqual(runtime.workflow.getQualifiedCallGoalSnapshot(), {
      metric: 'qualified_calls_booked',
      target: 6,
      actual: 1,
      remaining: 5,
      achieved: false
    });
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('provider failure after a calendar action is terminal and never replays the action', async () => {
  const dataDir = temporaryDirectory();
  const clock = new ManualSchedulerClock('2027-03-08T12:00:00.000Z');
  const provider = new MockModelProvider((request) => {
    if (request.turn === 1) {
      return {
        reasoningSummary: 'Book the agreed sandbox call.',
        toolCall: {
          name: 'book_sandbox_call',
          args: { slotIso: '2027-03-22T10:00:00.000Z' }
        }
      };
    }
    throw new Error('Injected provider failure after a completed tool action.');
  });
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createLocalRuntime(dataDir, clock, provider);
    seedProspect(runtime, 'post-action-failure', true);
    runtime.workflow.events.enqueue({
      eventId: 'evt-post-action-failure',
      eventType: 'prospect_reply_received',
      logicalId: 'post-action-failure',
      prospectId: 'post-action-failure',
      payload: { prompt: 'The prospect agreed to a call.' }
    });

    const result = await runtime.workflow.processNextEvent(clock.now().toISOString());
    assert.ok(result && result.status === 'provider_error');
    assert.equal(runtime.workflow.events.getById('evt-post-action-failure')?.status, 'failed');
    assert.equal(runtime.workflow.events.getById('evt-post-action-failure')?.attempts, 1);
    assert.equal(new SandboxCalendarService(runtime.database).listAll().length, 1);
    assert.equal(await runtime.workflow.processNextEvent(clock.now().toISOString()), false);
    assert.equal(provider.calls, 2, 'No provider call may replay the action after the failure.');
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
