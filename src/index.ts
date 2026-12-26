import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Readable, Writable } from 'node:stream';

import dotenv from 'dotenv';

import { OperatorWorkflow } from './agents';
import {
  ApprovalRecord,
  KillSwitch,
  KillSwitchState,
  SqlApprovalStore
} from './approvals';
import { EventScheduler, EventSchedulerStatus, EventQueueStatus, SchedulerClock } from './events';
import { ModelProvider, MockModelProvider, OpenRouterProvider } from './executor';
import {
  FactoryDeliveryClient,
  ManualReviewDeliveryClient,
  SandboxCalendarService,
  SandboxDeliveryTransport,
  SandboxManualReviewTransport,
  SandboxMailService,
  createOperatorContractService,
  createRelayRuntime
} from './integrations';
import type { RelayRuntime } from './integrations/relay_runtime';
import { InMemoryTraceSink } from './observability';
import {
  OperatorDatabase,
  OwnerControlLogRecord,
  UsageCostSummary
} from './persistence';
import { loadRegistryBundle, RegistryBundle } from './registries';

dotenv.config({ quiet: true });

export interface RuntimeSummary {
  project: string;
  mode: 'mock' | 'openrouter';
  openRouterConfigured: boolean;
  sandboxOnly: boolean;
  nodeVersion: string;
}

type RuntimeMode = RuntimeSummary['mode'];

export interface OperationalStatus {
  asOf: string;
  scheduler: EventSchedulerStatus;
  events: EventQueueStatus;
  calendar: {
    totalBookings: number;
    uniqueProspectsBooked: number;
    qualifiedProspectsBooked: number;
  };
  qualifiedCallGoal: {
    metric: string;
    target: number;
    actual: number;
    remaining: number;
    achieved: boolean;
  };
  recovery: {
    recoveredInFlightEvents: number;
    recoveredAt: string;
  };
}

export interface OwnerApprovalDetail {
  id: string;
  runId: string;
  eventId: string;
  requestedAction: string;
  requestingAgent: string;
  prospectId: string | null;
  productId: string | null;
  reason: string;
  evidenceSummary: string;
  ownerRuleVersion: string;
  status: ApprovalRecord['status'];
  approvingOwner: string | null;
  decisionNote: string | null;
  finalActionResult: string | null;
  createdAt: string;
  decidedAt: string | null;
  updatedAt: string;
}

export interface OwnerGoalReport {
  asOf: string;
  period: 'runtime';
  startDate: null;
  endDate: string;
  metric: string;
  target: number;
  achievedCalls: number;
  remainingCalls: number;
  achieved: boolean;
  totalCalendarBookings: number;
  qualifiedBookings: number;
  unqualifiedBookings: number;
  pendingWork: number;
  failedWork: number;
  retriesPending: number;
}

const DEMO_RESPONSE =
  '[DEMO MOCK RESPONSE] The local workflow received this request; no external action was performed.';
const DEFAULT_REGISTRIES_DIR = path.resolve(__dirname, '../../registries');
const DEFAULT_DATA_DIR = path.resolve(__dirname, '../../.northstar');

function relayConfigurationPresent(): boolean {
  const settings = {
    SIMHOURS_RELAY_URL: process.env.SIMHOURS_RELAY_URL?.trim() ?? '',
    SIMHOURS_RELAY_KEY: process.env.SIMHOURS_RELAY_KEY?.trim() ?? '',
    SIMHOURS_STORAGE_KEY: process.env.SIMHOURS_STORAGE_KEY?.trim() ?? ''
  };
  const missingSettings = Object.entries(settings)
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missingSettings.length === Object.keys(settings).length) return false;
  if (missingSettings.length > 0) {
    throw new Error(
      `Partial Relay configuration; missing required settings: ${missingSettings.join(', ')}.`
    );
  }
  return true;
}

function resolveMode(rawMode: string | undefined): RuntimeMode {
  const mode = rawMode?.trim().toLowerCase() || 'mock';
  if (mode === 'mock' || mode === 'openrouter') return mode;
  throw new Error(`Unsupported OPERATOR_MODE "${rawMode}". Expected "mock" or "openrouter".`);
}

export function getRuntimeSummary(): RuntimeSummary {
  const mode = resolveMode(process.env.OPERATOR_MODE);
  const apiKey = process.env.OPENROUTER_API_KEY?.trim() || '';
  const openRouterConfigured = apiKey.length > 0 && apiKey !== 'your-openrouter-api-key-here';

  return {
    project: 'northstar-operator-agent',
    mode,
    openRouterConfigured,
    sandboxOnly: !relayConfigurationPresent(),
    nodeVersion: process.version
  };
}

export interface RuntimeOptions {
  mode?: string;
  dataDir?: string;
  registriesDir?: string;
  provider?: ModelProvider;
  traceSink?: InMemoryTraceSink;
  schedulerClock?: SchedulerClock;
}

export interface LocalRuntime {
  workflow: OperatorWorkflow;
  database: OperatorDatabase;
  approvals: SqlApprovalStore;
  killSwitch: KillSwitch;
  manualReview: ManualReviewDeliveryClient;
  provider: ModelProvider;
  traceSink: InMemoryTraceSink;
  bundle: RegistryBundle;
  scheduler: EventScheduler;
  getOperationalStatus(): OperationalStatus;
  listPendingApprovals(): OwnerApprovalDetail[];
  inspectApproval(approvalId: string): OwnerApprovalDetail;
  approveApproval(approvalId: string, note?: string): Promise<{ approval: OwnerApprovalDetail; result: unknown }>;
  rejectApproval(approvalId: string, note?: string): Promise<{ approval: OwnerApprovalDetail; result: unknown }>;
  pause(reason: string, actorId?: string): KillSwitchState & { audit: OwnerControlLogRecord };
  resume(actorId?: string): KillSwitchState & { audit: OwnerControlLogRecord };
  getOwnerGoalReport(): OwnerGoalReport;
  getUsageCostReport(scope?: UsageCostSummary['scope']): UsageCostSummary;
  close(): Promise<void>;
}

export function createRuntime(options: RuntimeOptions = {}): LocalRuntime {
  const mode = resolveMode(options.mode ?? process.env.OPERATOR_MODE);

  const bundle = loadRegistryBundle(options.registriesDir ?? DEFAULT_REGISTRIES_DIR);
  const dataDir = path.resolve(options.dataDir ?? DEFAULT_DATA_DIR);
  if (fs.existsSync(dataDir) && !fs.statSync(dataDir).isDirectory()) {
    throw new Error(`Runtime data path "${dataDir}" exists and is not a directory.`);
  }
  fs.mkdirSync(dataDir, { recursive: true });

  const databasePath = path.join(dataDir, 'operator.db');
  let database: OperatorDatabase | undefined;
  let approvals: SqlApprovalStore | undefined;

  try {
    database = new OperatorDatabase(databasePath);
    approvals = new SqlApprovalStore(databasePath);
    const killSwitch = new KillSwitch(path.join(dataDir, 'KILL_SWITCH'));
    const provider: ModelProvider = options.provider ?? (mode === 'openrouter'
      ? new OpenRouterProvider()
      : new MockModelProvider(() => ({
          reasoningSummary: 'Deterministic local demo response; no model API or external action was used.',
          finalText: DEMO_RESPONSE
        })));
    const traceSink = options.traceSink ?? new InMemoryTraceSink();
    const mail = new SandboxMailService(database);
    const calendar = new SandboxCalendarService(database);
    const manualReview = new ManualReviewDeliveryClient(database, new SandboxManualReviewTransport());
    const workflow = new OperatorWorkflow({
      bundle,
      opDb: database,
      approvals,
      killSwitch,
      provider,
      traceSink,
      mail,
      calendar,
      deliveryClient: new FactoryDeliveryClient(database, new SandboxDeliveryTransport()),
      manualReviewClient: manualReview
    });
    const scheduler = new EventScheduler(
      workflow.events,
      (nowIso) => workflow.processNextEvent(nowIso),
      {
        clock: options.schedulerClock,
        onError: (error) => {
          const errorName = error instanceof Error ? error.name : 'UnknownError';
          console.error(`[Scheduler] Processing failed (${errorName}); durable event state was retained.`);
        }
      }
    );
    const getOperationalStatus = (): OperationalStatus => {
      const asOf = scheduler.now().toISOString();
      return {
        asOf,
        scheduler: scheduler.getStatus(),
        events: workflow.events.getOperationalStatus(asOf),
        calendar: calendar.getCounts(),
        qualifiedCallGoal: workflow.getQualifiedCallGoalSnapshot(),
        recovery: workflow.recoveryStatus
      };
    };

    const owner = workflow.getOwner();
    const ownerId = owner.id;
    const safeApprovalDetail = (record: ApprovalRecord): OwnerApprovalDetail => ({
      id: record.id,
      runId: record.runId,
      eventId: record.eventId,
      requestedAction: record.requestedAction,
      requestingAgent: record.requestingAgent,
      prospectId: record.prospectId,
      productId: record.productId,
      reason: record.reason,
      evidenceSummary: record.evidenceSummary,
      ownerRuleVersion: record.ownerRuleVersion,
      status: record.status,
      approvingOwner: record.approvingOwner,
      decisionNote: record.decisionNote,
      finalActionResult: record.finalActionResult,
      createdAt: record.createdAt,
      decidedAt: record.decidedAt,
      updatedAt: record.updatedAt
    });
    const listPendingApprovals = (): OwnerApprovalDetail[] =>
      approvals!.listPending().map(safeApprovalDetail);
    const inspectApproval = (approvalId: string): OwnerApprovalDetail => {
      if (!approvalId.trim()) throw new Error('Approval ID must not be blank.');
      const record = approvals!.getById(approvalId);
      if (!record) throw new Error(`Approval not found: ${approvalId}`);
      return safeApprovalDetail(record);
    };
    const approveApproval = async (approvalId: string, note?: string) => {
      const result = await workflow.resolveApprovalAndResume({
        approvalId,
        approved: true,
        note,
        decidingOwnerId: ownerId
      });
      return { approval: inspectApproval(approvalId), result };
    };
    const rejectApproval = async (approvalId: string, note?: string) => {
      const result = await workflow.resolveApprovalAndResume({
        approvalId,
        approved: false,
        note,
        decidingOwnerId: ownerId
      });
      return { approval: inspectApproval(approvalId), result };
    };
    const pause = (reason: string, actorId = ownerId) => {
      if (!reason.trim()) throw new Error('Pause reason must not be blank.');
      if (actorId !== ownerId) throw new Error(`Unauthorized owner control actor: ${actorId}`);
      const state = killSwitch.engage(reason, actorId);
      const audit = database!.recordOwnerControlAction({
        action: 'pause',
        actorId,
        reason
      });
      return { ...state, audit };
    };
    const resume = (actorId = ownerId) => {
      if (actorId !== ownerId) throw new Error(`Unauthorized owner control actor: ${actorId}`);
      const state = killSwitch.resume(actorId);
      const audit = database!.recordOwnerControlAction({
        action: 'resume',
        actorId
      });
      return { ...state, audit };
    };
    const getOwnerGoalReport = (): OwnerGoalReport => {
      const asOf = scheduler.now().toISOString();
      const eventStatus = workflow.events.getOperationalStatus(asOf);
      const goal = workflow.getQualifiedCallGoalSnapshot();
      const calendarCounts = calendar.getCounts();
      const qualifiedBookingRow = database!.db
        .prepare('SELECT COUNT(*) AS count FROM sandbox_calendar_bookings WHERE qualified = 1')
        .get() as { count: number | bigint };
      const qualifiedBookingCount = Number(qualifiedBookingRow.count);
      return {
        asOf,
        period: 'runtime',
        startDate: null,
        endDate: asOf,
        metric: goal.metric,
        target: goal.target,
        achievedCalls: goal.actual,
        remainingCalls: goal.remaining,
        achieved: goal.achieved,
        totalCalendarBookings: calendarCounts.totalBookings,
        qualifiedBookings: qualifiedBookingCount,
        unqualifiedBookings: calendarCounts.totalBookings - qualifiedBookingCount,
        pendingWork: eventStatus.pending,
        failedWork: eventStatus.failed,
        retriesPending: eventStatus.retriesPending
      };
    };
    const getUsageCostReport = (scope: UsageCostSummary['scope'] = 'all'): UsageCostSummary =>
      database!.getUsageCostSummary(scope);

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      const closeErrors: unknown[] = [];
      try {
        await scheduler.stop();
      } catch (err) {
        closeErrors.push(err);
      }
      try {
        await workflow.shutdown();
      } catch (err) {
        closeErrors.push(err);
      }
      try {
        approvals!.close();
      } catch (err) {
        closeErrors.push(err);
      }
      try {
        database!.close();
      } catch (err) {
        closeErrors.push(err);
      }
      if (closeErrors.length > 0) {
        throw new AggregateError(closeErrors, 'Failed to shut down the local runtime cleanly.');
      }
    };

    return {
      workflow,
      database,
      approvals,
      killSwitch,
      manualReview,
      provider,
      traceSink,
      bundle,
      scheduler,
      getOperationalStatus,
      listPendingApprovals,
      inspectApproval,
      approveApproval,
      rejectApproval,
      pause,
      resume,
      getOwnerGoalReport,
      getUsageCostReport,
      close
    };
  } catch (startupError) {
    const cleanupErrors: unknown[] = [];
    try {
      approvals?.close();
    } catch (err) {
      cleanupErrors.push(err);
    }
    try {
      database?.close();
    } catch (err) {
      cleanupErrors.push(err);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [startupError, ...cleanupErrors],
        'Local runtime startup failed and resource cleanup was incomplete.'
      );
    }
    throw startupError;
  }
}

async function handleCommand(
  line: string,
  runtime: LocalRuntime,
  output: Writable
): Promise<boolean> {
  const input = line.trim();
  if (!input) return false;

  const separator = input.indexOf(' ');
  const command = (separator === -1 ? input : input.slice(0, separator)).toLowerCase();
  const argument = separator === -1 ? '' : input.slice(separator + 1).trim();

  try {
    switch (command) {
      case 'help':
        output.write(
          'Commands:\n' +
          '  help\n' +
          '  trigger <prompt>\n' +
          '  process\n' +
          '  status\n' +
          '  approvals\n' +
          '  approval <id>\n' +
          '  approve <id> [note]\n' +
          '  reject <id> [note]\n' +
          '  pause <reason>\n' +
          '  resume\n' +
          '  goals\n' +
          '  usage [all|operational|evaluation|replay]\n' +
          '  exit\n' +
          'Due events process automatically; this local deterministic runtime does not perform external actions.\n'
        );
        break;
      case 'trigger': {
        if (!argument) {
          output.write('Usage: trigger <prompt>\n');
          break;
        }
        const uniqueId = crypto.randomUUID();
        const { event } = runtime.workflow.events.enqueue({
          eventId: `evt-${uniqueId}`,
          eventType: 'manual_trigger',
          logicalId: `cli:${uniqueId}`,
          payload: { prompt: argument }
        });
        output.write(`Queued event ${event.eventId} (${event.status}).\n`);
        break;
      }
      case 'process': {
        const result = await runtime.workflow.processNextEvent();
        if (result === false) {
          output.write('No due event was processed.\n');
        } else {
          output.write(`Event processing result: ${result.status}.\n`);
        }
        break;
      }
      case 'status': {
        const status = {
          ...runtime.getOperationalStatus(),
          killSwitch: runtime.killSwitch.status(),
          pendingApprovals: runtime.listPendingApprovals().length
        };
        output.write(`Operational status: ${JSON.stringify(status)}\n`);
        break;
      }
      case 'approvals':
        output.write(`Pending approvals: ${JSON.stringify(runtime.listPendingApprovals())}\n`);
        break;
      case 'approval': {
        if (!argument) {
          output.write('Usage: approval <id>\n');
          break;
        }
        output.write(`Approval: ${JSON.stringify(runtime.inspectApproval(argument))}\n`);
        break;
      }
      case 'approve': {
        const parts = argument.split(/\s+/);
        const approvalId = parts.shift();
        if (!approvalId) {
          output.write('Usage: approve <id> [note]\n');
          break;
        }
        const note = parts.join(' ').trim() || undefined;
        const response = await runtime.approveApproval(approvalId, note);
        output.write(`Approval decision: ${JSON.stringify(response)}\n`);
        break;
      }
      case 'reject':
      case 'deny': {
        const parts = argument.split(/\s+/);
        const approvalId = parts.shift();
        if (!approvalId) {
          output.write('Usage: reject <id> [note]\n');
          break;
        }
        const note = parts.join(' ').trim() || undefined;
        const response = await runtime.rejectApproval(approvalId, note);
        output.write(`Approval decision: ${JSON.stringify(response)}\n`);
        break;
      }
      case 'pause': {
        if (!argument) {
          output.write('Usage: pause <reason>\n');
          break;
        }
        output.write(`Kill switch paused: ${JSON.stringify(runtime.pause(argument))}\n`);
        break;
      }
      case 'resume':
        output.write(`Kill switch resumed: ${JSON.stringify(runtime.resume())}\n`);
        break;
      case 'goals':
      case 'goal':
        output.write(`Goal report: ${JSON.stringify(runtime.getOwnerGoalReport())}\n`);
        break;
      case 'usage':
      case 'cost':
      case 'costs': {
        const scope = argument.trim() as UsageCostSummary['scope'];
        if (scope && !['all', 'operational', 'evaluation', 'replay'].includes(scope)) {
          output.write('Usage scope must be one of: all, operational, evaluation, replay\n');
          break;
        }
        output.write(`Usage/cost report: ${JSON.stringify(runtime.getUsageCostReport(scope || 'all'))}\n`);
        break;
      }
      case 'exit':
        output.write('Shutting down the local runtime.\n');
        return true;
      default:
        output.write(`Unknown command "${command}". Type "help" for commands.\n`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    output.write(`Command failed: ${message}\n`);
  }
  return false;
}

export async function runCli(
  runtime: LocalRuntime,
  input: Readable = process.stdin,
  output: Writable = process.stdout
): Promise<void> {
  const terminal = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    output.write(
      `Northstar Operator Agent — ${runtime.provider.name === 'mock' ? 'local mock demo' : 'OpenRouter runtime'}. Type "help" for commands.\n`
    );
    output.write('northstar> ');
    for await (const line of terminal) {
      if (await handleCommand(line, runtime, output)) break;
      output.write('northstar> ');
    }
  } finally {
    try {
      terminal.close();
    } finally {
      await runtime.close();
    }
  }
}

async function main(): Promise<void> {
  const runtime = createRuntime();
  let relayRuntime: RelayRuntime | undefined;
  try {
    if (relayConfigurationPresent()) {
      relayRuntime = createRelayRuntime({
        handlerFactory: (store) =>
          createOperatorContractService(
            store,
            {},
            {
              provider: runtime.provider.name,
              runAgent: (input) => runtime.workflow.runAgent(input),
              resolveApprovalAndResume: (input) =>
                runtime.workflow.resolveApprovalAndResume(input),
              worldToolPolicy: (tool) =>
                runtime.workflow.getWorldToolPolicy('lead-operator', tool.name)
            },
            {
              relaySafeMode: process.env.SIMHOURS_RELAY_SAFE_MODE?.trim() === 'true'
            }
          )
      });
      await relayRuntime.initialize();
      void relayRuntime.worker.run().catch(() => {
        console.error('[Relay] Worker stopped unexpectedly; durable pending messages were retained.');
      });
    }
    runtime.scheduler.start();
    const summary = getRuntimeSummary();
    console.log(JSON.stringify(summary, null, 2));
    await runCli(runtime);
  } finally {
    const closeErrors: unknown[] = [];
    try {
      await relayRuntime?.close();
    } catch (error) {
      closeErrors.push(error);
    }
    try {
      await runtime.close();
    } catch (error) {
      closeErrors.push(error);
    }
    if (closeErrors.length > 0) {
      throw new AggregateError(closeErrors, 'Northstar runtime shutdown was incomplete.');
    }
  }
}

if (require.main === module) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Northstar runtime failed: ${message}`);
    process.exitCode = 1;
  });
}
