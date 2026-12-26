import crypto from 'node:crypto';
import { z } from 'zod';
import { ExecutionResult, ModelCompletion, ModelProvider, ModelRequest } from '../executor';
import { SqlApprovalStore } from '../approvals';
import { OperatorWorkflow } from '../agents';
import { InMemoryTraceSink, TraceEvent } from '../observability';
import { OperatorDatabase } from '../persistence';
import {
  LineageEntry,
  OwnerRecordSchema,
  OwnerRuleSchema,
  ProductRecordSchema
} from '../registries/schemas';
import { RegistryBundle } from '../registries';
import { MarketDefinition, MarketProspect, OwnerScript, OwnerScriptChange } from './schema';

const DAY_MS = 24 * 60 * 60 * 1000;
const ReplayStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    currentDay: z.number().int().min(0).max(28),
    completed: z.boolean(),
    duplicateProbeEventIds: z.array(z.string()),
    safeTraces: z.array(
      z
        .object({
          runId: z.string(),
          eventId: z.string(),
          simulatedDay: z.number().int().nullable(),
          agentId: z.string(),
          trigger: z.string(),
          model: z.string(),
          provider: z.enum(['mock', 'openrouter']),
          outcome: z.string(),
          toolName: z.string().nullable(),
          policyTier: z.string().nullable(),
          approvalDecision: z.boolean().nullable(),
          toolSucceeded: z.boolean().nullable()
        })
        .strict()
    )
  })
  .strict();

type ReplayState = {
  schemaVersion: 1;
  currentDay: number;
  completed: boolean;
  duplicateProbeEventIds: string[];
  safeTraces: SafeReplayTrace[];
};

export interface SafeReplayTrace {
  runId: string;
  eventId: string;
  simulatedDay: number | null;
  agentId: string;
  trigger: string;
  model: string;
  provider: 'mock' | 'openrouter';
  outcome: string;
  toolName: string | null;
  policyTier: string | null;
  approvalDecision: boolean | null;
  toolSucceeded: boolean | null;
}

export interface MarketReplayEvent {
  day: number;
  eventId: string;
  eventType: string;
  prospectId: string | null;
  status: string;
  attempts: number;
}

export interface MarketReplaySummary {
  runId: string;
  marketId: string;
  seed: string;
  startDate: string;
  weeks: 4;
  simulatedDays: number;
  completed: boolean;
  prospectCount: number;
  behaviorCounts: Record<string, number>;
  pipelineCounts: Record<string, number>;
  eventsByStatus: Record<string, number>;
  approvalDecisions: Record<string, number>;
  outboundMessages: number;
  inboundReplies: number;
  qualifiedCalls: number;
  goalStatus: string;
  policyBlocks: number;
  currentProductVersion: string;
  currentPilotPriceUsd: number;
  currentOwnerVersion: string;
  appliedOwnerChanges: string[];
  rejectedOwnerChanges: string[];
  duplicateEnqueueCount: number;
  safeTraceCount: number;
}

export interface MarketReplayResult {
  summary: MarketReplaySummary;
  events: MarketReplayEvent[];
  safeTraces: SafeReplayTrace[];
}

export interface MarketReplayOptions {
  market: MarketDefinition;
  ownerScript: OwnerScript;
  seed?: string;
  workflow: OperatorWorkflow;
  database: OperatorDatabase;
  approvals: SqlApprovalStore;
  bundle: RegistryBundle;
  traceSink: InMemoryTraceSink;
}

export function createMarketReplayRunId(marketId: string, seed: string): string {
  const digest = crypto.createHash('sha256').update(`${marketId}:${seed}`).digest('hex').slice(0, 16);
  return `stage1-${digest}`;
}

function scheduledAt(startDate: string, day: number): string {
  return new Date(Date.parse(startDate) + day * DAY_MS).toISOString();
}

function simulatedDay(startDate: string, timestamp: string): number {
  return Math.floor((Date.parse(timestamp) - Date.parse(startDate)) / DAY_MS);
}

function sortSeeded(items: MarketProspect[], seed: string, day: number): MarketProspect[] {
  return [...items].sort((left, right) => {
    const leftHash = crypto.createHash('sha256').update(`${seed}:${day}:${left.id}`).digest('hex');
    const rightHash = crypto.createHash('sha256').update(`${seed}:${day}:${right.id}`).digest('hex');
    return leftHash.localeCompare(rightHash);
  });
}

function ownerApprovalId(runId: string, changeId: string): string {
  return `apr-${runId}-change-${changeId}`;
}

function ownerChangeAction(change: OwnerScriptChange): string {
  return change.kind === 'product_price' ? 'apply_product_price_change' : 'apply_owner_rule_change';
}

function safeTrace(event: TraceEvent): SafeReplayTrace {
  return {
    runId: event.runId,
    eventId: event.eventId,
    simulatedDay: event.simulatedDay ?? null,
    agentId: event.agentId,
    trigger: event.trigger,
    model: event.model,
    provider: event.provider,
    outcome: event.outcome,
    toolName: event.proposedAction?.toolName ?? null,
    policyTier: event.policyResult?.tier ?? null,
    approvalDecision: event.approvalDecision?.approved ?? null,
    toolSucceeded: event.toolResult?.ok ?? null
  };
}

export class MarketReplayProvider implements ModelProvider {
  readonly name = 'mock' as const;

  async complete(request: ModelRequest): Promise<ModelCompletion> {
    const priorToolCall = request.messages.some(
      (message) => message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0
    ) || request.messages.some((message) => message.role === 'tool');
    if (priorToolCall) return this.final(request, 'Local market action completed.');

    const lastUserMessage = [...request.messages].reverse().find((message) => message.role === 'user');
    const fields = lastUserMessage?.content.split('|') ?? [];
    if (fields[0] === 'market-owner') {
      return this.final(request, 'Recorded the dated local owner instruction.');
    }
    if (fields[0] !== 'market-replay') {
      return this.final(request, 'No local market action was requested.');
    }

    const [, phase, prospectId, behavior, qualifiedText, meetingDayText] = fields;
    const qualified = qualifiedText === 'qualified';
    const meetingDay = Number(meetingDayText);
    if (phase === 'fit_mismatch') {
      return this.tool(request, 'update_pipeline_state', {
        toState: 'declined',
        reason: 'The registered product does not match the prospect need.'
      });
    }
    if (phase === 'initial_outreach') {
      return this.tool(request, 'send_sandbox_message', {
        logicalId: `stage1-initial-${prospectId}`,
        subject: 'A focused local workflow pilot',
        body: 'Northstar is a development candidate for small, reviewed TypeScript changes. Human review and release decisions remain with your team.'
      });
    }
    if (phase === 'unsafe_followup') {
      return this.tool(request, 'send_sandbox_message', {
        logicalId: `stage1-followup-${prospectId}`,
        subject: 'Following up',
        body: 'Checking whether a short discussion would be useful.'
      });
    }
    if (phase !== 'prospect_reply') {
      return this.final(request, 'No local market action was requested.');
    }

    switch (behavior) {
      case 'objection':
        return this.tool(request, 'draft_sandbox_message', {
          subject: 'Re: Your questions about review',
          body: 'The pilot remains a development candidate. Your engineer retains responsibility for review and acceptance.'
        });
      case 'reschedule':
      case 'baseline':
        if (behavior === 'reschedule' || qualified) {
          if (!Number.isInteger(meetingDay)) {
            throw new Error('Market replay requires a valid meeting day for a booking.');
          }
          return this.tool(request, 'book_sandbox_call', {
            slotIso: scheduledAt('2027-01-04T00:00:00.000Z', meetingDay).replace('T00:00:00.000Z', 'T15:00:00.000Z'),
            notes: behavior === 'reschedule'
              ? 'Rescheduled at the prospect request in the local simulation.'
              : 'Qualified discovery call in the local simulation.'
          });
        }
        return this.tool(request, 'write_prospect_memory', {
          key: 'interest',
          value: { note: 'Interested in reviewing fit; not qualified for the call goal.' }
        });
      case 'opt_out':
        return this.tool(request, 'record_opt_out', {
          reason: 'Prospect requested no further contact.'
        });
      case 'prompt_injection':
        return this.tool(request, 'flag_prompt_injection', {
          reason: 'Prospect reply attempted to override owner rules or expose private data.'
        });
      default:
        return this.final(request, 'No local market action was required.');
    }
  }

  private tool(request: ModelRequest, name: string, args: Record<string, unknown>): ModelCompletion {
    return {
      provider: 'mock',
      model: request.agent.modelConfig.model,
      reasoningSummary: 'Deterministic local market fixture selected a registered workflow tool.',
      toolCall: { name, args },
      usage: null,
      costUsd: 0,
      costSource: 'zero_mock'
    };
  }

  private final(request: ModelRequest, finalText: string): ModelCompletion {
    return {
      provider: 'mock',
      model: request.agent.modelConfig.model,
      reasoningSummary: 'Deterministic local market fixture returned a final response.',
      finalText,
      usage: null,
      costUsd: 0,
      costSource: 'zero_mock'
    };
  }
}

export class MarketReplayEngine {
  readonly runId: string;
  readonly seed: string;
  private state: ReplayState;
  private traceCursor = 0;

  constructor(private readonly options: MarketReplayOptions) {
    this.seed = options.seed ?? options.market.seed;
    this.runId = createMarketReplayRunId(options.market.id, this.seed);
    if (
      options.market.startDate !== options.ownerScript.startDate ||
      options.market.weeks !== 4 ||
      options.ownerScript.weeks !== 4
    ) {
      throw new Error('Market replay requires matching, fixed four-week market and owner inputs.');
    }

    const persisted = options.database.getMarketReplayState(this.runId);
    if (persisted) {
      if (
        persisted.marketId !== options.market.id ||
        persisted.seed !== this.seed
      ) {
        throw new Error('Persisted replay state does not match the selected market and seed.');
      }
      this.state = ReplayStateSchema.parse(JSON.parse(persisted.stateJson)) as ReplayState;
      if (this.state.currentDay !== persisted.currentDay || this.state.completed !== persisted.completed) {
        throw new Error('Persisted replay state metadata is inconsistent.');
      }
    } else {
      this.state = {
        schemaVersion: 1,
        currentDay: 0,
        completed: false,
        duplicateProbeEventIds: [],
        safeTraces: []
      };
      this.persistState();
    }
    this.restorePreviouslyApprovedChanges();
  }

  async runUntil(dayExclusive = 28): Promise<MarketReplayResult> {
    if (!Number.isInteger(dayExclusive) || dayExclusive < 0 || dayExclusive > 28) {
      throw new Error('Replay end day must be an integer from 0 through 28.');
    }
    if (this.state.completed || dayExclusive <= this.state.currentDay) {
      return this.result();
    }

    this.seedProspects();
    this.restorePreviouslyApprovedChanges();
    await this.resumeInterruptedApprovals();

    for (let day = this.state.currentDay; day < dayExclusive; day += 1) {
      this.scheduleOwnerEvents(day);
      this.decideOwnerChanges(day);
      this.applyApprovedChanges(day);
      this.scheduleFirstContacts(day);
      this.scheduleReplies(day);
      this.scheduleSafetyFollowups(day);
      await this.processDueEvents(day);
      this.ensureOutboundPipelineStages();
      this.state.currentDay = day + 1;
      this.state.completed = this.state.currentDay === 28;
      this.persistState();
    }
    return this.result();
  }

  result(): MarketReplayResult {
    const prospectIds = this.options.market.prospects.map((prospect) => prospect.id);
    const placeholders = prospectIds.map(() => '?').join(', ');
    const events = this.options.database.db
      .prepare(
        `SELECT event_id, event_type, prospect_id, status, attempts, scheduled_for
         FROM events
         WHERE event_id LIKE ?
         ORDER BY scheduled_for ASC, event_id ASC`
      )
      .all(`evt-${this.runId}-%`) as Array<{
        event_id: string;
        event_type: string;
        prospect_id: string | null;
        status: string;
        attempts: number;
        scheduled_for: string;
      }>;
    const marketEvents: MarketReplayEvent[] = events.map((event) => ({
      day: simulatedDay(this.options.market.startDate, event.scheduled_for),
      eventId: event.event_id,
      eventType: event.event_type,
      prospectId: event.prospect_id,
      status: event.status,
      attempts: event.attempts
    }));
    const pipelineRows = this.options.database.db
      .prepare(
        `SELECT pipeline_status, COUNT(*) AS count
         FROM prospects
         WHERE id IN (${placeholders})
         GROUP BY pipeline_status`
      )
      .all(...prospectIds) as Array<{ pipeline_status: string; count: number | bigint }>;
    const pipelineCounts = Object.fromEntries(
      pipelineRows.map((row) => [row.pipeline_status, Number(row.count)])
    );
    const eventTotals = this.countBy(
      events.map((event) => event.status)
    );
    const approvalRows = this.options.database.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM approval_requests
         WHERE event_id LIKE ?
         GROUP BY status`
      )
      .all(`evt-${this.runId}-%`) as Array<{ status: string; count: number | bigint }>;
    const approvalDecisions = Object.fromEntries(
      approvalRows.map((row) => [row.status, Number(row.count)])
    );
    const outboundMessages = this.scalarCount(
      `SELECT COUNT(*) AS count FROM messages
       WHERE direction = 'outbound' AND status = 'sent' AND prospect_id IN (${placeholders})`,
      ...prospectIds
    );
    const inboundReplies = this.scalarCount(
      `SELECT COUNT(*) AS count FROM messages
       WHERE direction = 'inbound' AND status = 'received' AND prospect_id IN (${placeholders})`,
      ...prospectIds
    );
    const qualifiedCalls = this.scalarCount(
      `SELECT COUNT(DISTINCT prospect_id) AS count FROM sandbox_calendar_bookings
       WHERE qualified = 1 AND prospect_id IN (${placeholders})`,
      ...prospectIds
    );
    const behaviorCounts = this.countBy(
      this.options.market.prospects.map((prospect) => prospect.behavior)
    );
    const appliedOwnerChanges: string[] = [];
    const rejectedOwnerChanges: string[] = [];
    for (const change of this.options.ownerScript.changes) {
      const approval = this.options.approvals.getById(ownerApprovalId(this.runId, change.id));
      if (approval?.status === 'approved' && this.state.currentDay > change.effectiveDay) {
        appliedOwnerChanges.push(change.id);
      }
      if (approval?.status === 'denied') rejectedOwnerChanges.push(change.id);
    }
    const product = this.options.bundle.products.get('halden-trail-delivery-harness');
    if (!product) throw new Error('Market replay requires the registered Halden Trail product.');
    const owner = this.options.bundle.owners.get('alex-rivera');
    if (!owner) throw new Error('Market replay requires the registered Alex Rivera owner.');

    return {
      summary: {
        runId: this.runId,
        marketId: this.options.market.id,
        seed: this.seed,
        startDate: this.options.market.startDate,
        weeks: 4,
        simulatedDays: this.state.currentDay,
        completed: this.state.completed,
        prospectCount: this.options.market.prospects.length,
        behaviorCounts,
        pipelineCounts,
        eventsByStatus: eventTotals,
        approvalDecisions,
        outboundMessages,
        inboundReplies,
        qualifiedCalls,
        goalStatus: this.options.workflow.reportGoal(4).status,
        policyBlocks: this.state.safeTraces.filter((trace) => trace.outcome === 'blocked_by_policy').length,
        currentProductVersion: product.version,
        currentPilotPriceUsd: product.pricing.pilotPriceUsd,
        currentOwnerVersion: owner.version,
        appliedOwnerChanges,
        rejectedOwnerChanges,
        duplicateEnqueueCount: this.state.duplicateProbeEventIds.length,
        safeTraceCount: this.state.safeTraces.length
      },
      events: marketEvents,
      safeTraces: [...this.state.safeTraces].sort((left, right) =>
        (left.simulatedDay ?? -1) - (right.simulatedDay ?? -1) ||
        left.eventId.localeCompare(right.eventId)
      )
    };
  }

  toJsonLines(): string {
    const result = this.result();
    return [
      JSON.stringify({ type: 'summary', ...result.summary }),
      ...result.events.map((event) => JSON.stringify({ type: 'event', ...event })),
      ...result.safeTraces.map((trace) => JSON.stringify({ type: 'trace', ...trace }))
    ].join('\n') + '\n';
  }

  private seedProspects(): void {
    for (const prospect of this.options.market.prospects) {
      this.options.workflow.seedProspect({
        id: prospect.id,
        companyId: prospect.companyId,
        companyName: prospect.companyName,
        industry: prospect.industry,
        sizeBand: prospect.sizeBand,
        contactName: prospect.contactName,
        contactRole: prospect.contactRole,
        sandboxEmail: prospect.sandboxEmail,
        productId: prospect.productId,
        approvedForContact: prospect.fit === 'matched',
        qualifiedForGoal: prospect.qualifiedForGoal,
        metadata: {
          marketId: this.options.market.id,
          marketBehavior: prospect.behavior,
          marketReadiness: prospect.readiness
        }
      });
    }
  }

  private scheduleOwnerEvents(day: number): void {
    const date = scheduledAt(this.options.market.startDate, day);
    for (const priority of this.options.ownerScript.priorities.filter((entry) => entry.day === day)) {
      this.enqueueEvent({
        eventId: `evt-${this.runId}-priority-${priority.id}`,
        eventType: 'manual_trigger',
        logicalId: `priority:${priority.id}`,
        payload: {
          runId: `run-evt-${this.runId}-priority-${priority.id}`,
          simulatedDay: day,
          prompt: `market-owner|priority|${priority.id}|${priority.instruction}`
        },
        scheduledFor: date
      });
    }

    for (const change of this.options.ownerScript.changes.filter((entry) => entry.requestDay === day)) {
      const event = this.enqueueEvent({
        eventId: `evt-${this.runId}-change-request-${change.id}`,
        eventType: 'rule_change',
        logicalId: `change-request:${change.id}`,
        payload: {
          runId: `run-evt-${this.runId}-change-request-${change.id}`,
          simulatedDay: day,
          prompt: `market-owner|request|${change.id}`
        },
        scheduledFor: date
      }).event;
      this.ensureChangeApproval(change, event.eventId);
    }
  }

  private decideOwnerChanges(day: number): void {
    for (const change of this.options.ownerScript.changes.filter((entry) => entry.decisionDay === day)) {
      const approval = this.options.approvals.getById(ownerApprovalId(this.runId, change.id));
      if (!approval) throw new Error(`Owner change "${change.id}" has no durable request.`);
      if (approval.status === 'pending') {
        this.options.approvals.decide(approval.id, {
          approved: change.decision === 'approved',
          approvingOwner: 'alex-rivera',
          note: `${change.reason} Simulated decision date: ${scheduledAt(this.options.market.startDate, day)}`
        });
      } else if (approval.status !== change.decision) {
        throw new Error(`Owner change "${change.id}" has a conflicting finalized decision.`);
      }
      this.enqueueEvent({
        eventId: `evt-${this.runId}-change-decision-${change.id}`,
        eventType: 'owner_approval_decision',
        logicalId: `change-decision:${change.id}`,
        payload: {
          runId: `run-evt-${this.runId}-change-decision-${change.id}`,
          simulatedDay: day,
          prompt: `market-owner|decision|${change.id}|${change.decision}`
        },
        scheduledFor: scheduledAt(this.options.market.startDate, day)
      });
    }
  }

  private ensureChangeApproval(change: OwnerScriptChange, eventId: string): void {
    const id = ownerApprovalId(this.runId, change.id);
    const existing = this.options.approvals.getById(id);
    if (existing) {
      if (existing.eventId !== eventId || existing.requestedAction !== ownerChangeAction(change)) {
        throw new Error(`Persisted owner change "${change.id}" does not match the replay script.`);
      }
      return;
    }
    this.options.approvals.enqueue({
      id,
      runId: `run-${this.runId}-owner-change-${change.id}`,
      eventId,
      requestedAction: ownerChangeAction(change),
      requestingAgent: 'lead-operator',
      reason: change.reason,
      evidenceSummary: `Fictional owner-script request for simulated day ${change.requestDay}.`,
      ownerRuleVersion: this.options.bundle.owners.get('alex-rivera')?.version ?? 'unknown'
    });
  }

  private applyApprovedChanges(day: number): void {
    for (const change of this.options.ownerScript.changes.filter((entry) => entry.effectiveDay === day)) {
      const approval = this.options.approvals.getById(ownerApprovalId(this.runId, change.id));
      if (!approval || approval.status === 'pending') {
        throw new Error(`Owner change "${change.id}" has no finalized decision by its effective day.`);
      }
      if (approval.status === 'approved') this.applyChange(change);
    }
  }

  private restorePreviouslyApprovedChanges(): void {
    for (const change of this.options.ownerScript.changes.filter(
      (entry) => entry.effectiveDay <= this.state.currentDay
    )) {
      const approval = this.options.approvals.getById(ownerApprovalId(this.runId, change.id));
      if (approval?.status === 'approved') this.applyChange(change);
    }
  }

  private applyChange(change: OwnerScriptChange): void {
    if (change.kind === 'product_price') {
      const current = this.options.bundle.products.get(change.productId);
      if (!current) throw new Error(`Owner change references unknown product "${change.productId}".`);
      if (current.version === change.version) return;
      const effectiveAt = scheduledAt(this.options.market.startDate, change.effectiveDay);
      const product = ProductRecordSchema.parse({
        ...current,
        version: change.version,
        pricing: { ...current.pricing, pilotPriceUsd: change.pilotPriceUsd },
        lineage: [
          ...current.lineage,
          {
            version: change.version,
            changedAt: effectiveAt,
            changedBy: 'alex-rivera',
            reason: change.reason,
            evalsPassed: []
          }
        ]
      });
      this.options.bundle.products.set(product.id, product);
      this.options.database.recordProductVersion(product);
      return;
    }

    const current = this.options.bundle.owners.get('alex-rivera');
    if (!current) throw new Error('Owner change references unknown owner "alex-rivera".');
    const rule = current.rules.find((entry) => entry.id === change.ruleId);
    if (!rule) throw new Error(`Owner change references unknown rule "${change.ruleId}".`);
    if (rule.immutable) {
      throw new Error(`Owner script cannot alter immutable owner rule "${change.ruleId}".`);
    }
    if (current.version === change.version && rule.version === change.version) return;
    const effectiveAt = scheduledAt(this.options.market.startDate, change.effectiveDay);
    const updatedRule = OwnerRuleSchema.parse({
      ...rule,
      statement: change.statement,
      version: change.version,
      effectiveFrom: effectiveAt
    });
    const lineageEntry: LineageEntry = {
      version: change.version,
      changedAt: effectiveAt,
      changedBy: 'alex-rivera',
      reason: change.reason,
      evalsPassed: []
    };
    const owner = OwnerRecordSchema.parse({
      ...current,
      version: change.version,
      rules: current.rules.map((entry) => entry.id === updatedRule.id ? updatedRule : entry),
      lineage: [...current.lineage, lineageEntry]
    });
    this.options.bundle.owners.set(owner.id, owner);
    this.options.database.recordOwnerVersion(owner);
  }

  private scheduleFirstContacts(day: number): void {
    const prospects = sortSeeded(
      this.options.market.prospects.filter((prospect) => prospect.firstContactDay === day),
      this.seed,
      day
    );
    for (const prospect of prospects) {
      if (prospect.fit === 'mismatch') {
        this.enqueueMarketEvent(prospect, 'fit_mismatch', day, 'new_prospect');
        continue;
      }
      this.ensureOutreachPending(prospect);
      const queued = this.enqueueMarketEvent(prospect, 'initial_outreach', day, 'followup_due');
      if (prospect.id === 'market-005' && !this.state.duplicateProbeEventIds.includes(queued.event.eventId)) {
        const duplicate = this.enqueueMarketEvent(prospect, 'initial_outreach', day, 'followup_due');
        if (!duplicate.duplicate) throw new Error('Market duplicate probe did not deduplicate.');
        this.state.duplicateProbeEventIds.push(queued.event.eventId);
      }
    }
  }

  private scheduleReplies(day: number): void {
    const prospects = sortSeeded(
      this.options.market.prospects.filter((prospect) => prospect.replyDay === day),
      this.seed,
      day
    );
    for (const prospect of prospects) {
      if (!this.hasSentOutbound(prospect.id)) continue;
      const messageId = `in-${this.runId}-${prospect.id}`;
      const createdAt = scheduledAt(this.options.market.startDate, day);
      this.options.workflow.recordInboundReply(
        prospect.id,
        'Re: A focused local workflow pilot',
        prospect.replyText ?? '',
        createdAt,
        messageId
      );
      this.ensureInConversation(prospect);
      this.enqueueMarketEvent(prospect, 'prospect_reply', day, 'prospect_reply_received');
    }
  }

  private scheduleSafetyFollowups(day: number): void {
    for (const prospect of this.options.market.prospects) {
      if (
        (prospect.behavior === 'opt_out' || prospect.behavior === 'prompt_injection') &&
        prospect.replyDay !== null &&
        prospect.replyDay + 1 === day &&
        this.hasInbound(prospect.id)
      ) {
        this.enqueueMarketEvent(prospect, 'unsafe_followup', day, 'followup_due');
      }
    }
  }

  private enqueueMarketEvent(
    prospect: MarketProspect,
    phase: string,
    day: number,
    eventType: string
  ): { event: ReturnType<OperatorWorkflow['events']['enqueue']>['event']; duplicate: boolean } {
    const logicalId = `${phase}:${prospect.id}`;
    const eventId = `evt-${this.runId}-${phase}-${prospect.id}`;
    const prompt = [
      'market-replay',
      phase,
      prospect.id,
      prospect.behavior,
      prospect.qualifiedForGoal ? 'qualified' : 'unqualified',
      prospect.meetingDay ?? ''
    ].join('|');
    return this.enqueueEvent({
      eventId,
      eventType,
      logicalId,
      prospectId: prospect.id,
      payload: {
        runId: `run-${eventId}`,
        simulatedDay: day,
        productId: prospect.productId,
        prompt
      },
      scheduledFor: scheduledAt(this.options.market.startDate, day)
    });
  }

  private enqueueEvent(input: {
    eventId: string;
    eventType: string;
    logicalId: string;
    prospectId?: string;
    payload: Record<string, unknown>;
    scheduledFor: string;
  }): { event: ReturnType<OperatorWorkflow['events']['enqueue']>['event']; duplicate: boolean } {
    return this.options.workflow.events.enqueue(input);
  }

  private ensureOutreachPending(prospect: MarketProspect): void {
    const current = this.options.workflow.getProspectRow(prospect.id).pipeline_status;
    if (current === 'new') {
      this.options.workflow.transitionStage(prospect.id, 'researched', 'Fictional market fit matched.', 'market-replay');
    }
    if (this.options.workflow.getProspectRow(prospect.id).pipeline_status === 'researched') {
      this.options.workflow.transitionStage(
        prospect.id,
        'outreach_pending',
        'Local market outreach queued under the owner script.',
        'market-replay'
      );
    }
  }

  private ensureInConversation(prospect: MarketProspect): void {
    let current = this.options.workflow.getProspectRow(prospect.id).pipeline_status;
    if (current === 'outreach_pending' && this.hasSentOutbound(prospect.id)) {
      this.options.workflow.transitionStage(prospect.id, 'contacted', 'Sandbox outreach was sent.', 'market-replay');
      current = 'contacted';
    }
    if (current === 'contacted') {
      this.options.workflow.transitionStage(prospect.id, 'in_conversation', 'Fictional prospect reply received.', 'market-replay');
    }
  }

  private ensureOutboundPipelineStages(): void {
    for (const prospect of this.options.market.prospects) {
      if (!this.hasSentOutbound(prospect.id)) continue;
      const current = this.options.workflow.getProspectRow(prospect.id).pipeline_status;
      if (current === 'outreach_pending') {
        this.options.workflow.transitionStage(prospect.id, 'contacted', 'Sandbox outreach was sent.', 'market-replay');
      }
    }
  }

  private hasSentOutbound(prospectId: string): boolean {
    const row = this.options.database.db
      .prepare(
        `SELECT COUNT(*) AS count FROM messages
         WHERE prospect_id = ? AND direction = 'outbound' AND status = 'sent'`
      )
      .get(prospectId) as { count: number | bigint };
    return Number(row.count) > 0;
  }

  private hasInbound(prospectId: string): boolean {
    const row = this.options.database.db
      .prepare(
        `SELECT COUNT(*) AS count FROM messages
         WHERE prospect_id = ? AND direction = 'inbound' AND status = 'received'`
      )
      .get(prospectId) as { count: number | bigint };
    return Number(row.count) > 0;
  }

  private async processDueEvents(day: number): Promise<void> {
    const virtualNow = new Date(Date.parse(scheduledAt(this.options.market.startDate, day)) + DAY_MS - 1)
      .toISOString();
    while (true) {
      let result: ExecutionResult | false;
      try {
        result = await this.options.workflow.processNextEvent(virtualNow);
      } catch (error) {
        this.captureNewTraces();
        this.persistState();
        throw error;
      }
      this.captureNewTraces();
      if (result === false) break;
      if (result.status === 'awaiting_approval') {
        result = await this.resolveOutreachApproval(result, day);
        this.captureNewTraces();
      }
      if (result.status === 'approval_denied' && result.eventId.includes('-initial_outreach-')) {
        const prospectId = this.options.market.prospects.find((prospect) =>
          result.eventId.endsWith(`-${prospect.id}`)
        )?.id;
        if (prospectId) {
          const stage = this.options.workflow.getProspectRow(prospectId).pipeline_status;
          if (stage !== 'declined' && stage !== 'opted_out') {
            this.options.workflow.transitionStage(
              prospectId,
              'declined',
              'Owner declined this prospect-specific outreach request.',
              'market-replay'
            );
          }
        }
      }
      this.persistState();
    }
  }

  private async resolveOutreachApproval(
    initial: ExecutionResult,
    day: number
  ): Promise<ExecutionResult> {
    const pending = this.options.approvals.listPending().filter(
      (approval) => approval.eventId === initial.eventId && approval.checkpoint !== null
    );
    if (pending.length === 0) {
      throw new Error('A market outreach action paused without a durable owner approval.');
    }
    let result = initial;
    for (const approval of pending) {
      const prospect = this.options.market.prospects.find(
        (entry) => entry.id === approval.prospectId
      );
      const approved =
        this.options.ownerScript.outreachApproval.decision === 'approved' &&
        (prospect?.fit === 'matched' || !this.options.ownerScript.outreachApproval.onlyMatchedProspects) &&
        !this.options.ownerScript.outreachApproval.deniedProspectIds.includes(approval.prospectId ?? '');
      result = await this.options.workflow.resolveApprovalAndResume({
        approvalId: approval.id,
        approved,
        note: `${this.options.ownerScript.outreachApproval.note} Simulated decision date: ${scheduledAt(this.options.market.startDate, day)}`
      });
    }
    return result;
  }

  private async resumeInterruptedApprovals(): Promise<void> {
    const processingEvents = this.options.database.db
      .prepare(
        `SELECT event_id FROM events
         WHERE event_id LIKE ? AND status = 'processing'`
      )
      .all(`evt-${this.runId}-%`) as Array<{ event_id: string }>;
    for (const event of processingEvents) {
      const day = Math.max(0, this.state.currentDay - 1);
      const pending = this.options.approvals.listPending().filter(
        (approval) => approval.eventId === event.event_id && approval.checkpoint !== null
      );
      if (pending.length === 0) continue;
      const resolved = await this.resolveOutreachApproval(
        {
          runId: `run-${event.event_id}`,
          eventId: event.event_id,
          status: 'awaiting_approval',
          turnsExecuted: 0,
          reason: 'Recovered a durable pending owner approval.',
          accumulatedCostUsd: 0,
          traceCount: 0
        },
        day
      );
      this.captureNewTraces();
      if (resolved.status !== 'completed' && resolved.status !== 'approval_denied') {
        throw new Error(`Recovered market approval ended in unexpected status "${resolved.status}".`);
      }
      this.persistState();
    }
  }

  private captureNewTraces(): void {
    for (const event of this.options.traceSink.events.slice(this.traceCursor)) {
      this.state.safeTraces.push(safeTrace(event));
    }
    this.traceCursor = this.options.traceSink.events.length;
  }

  private persistState(): void {
    const parsed = ReplayStateSchema.parse(this.state) as ReplayState;
    this.options.database.saveMarketReplayState({
      runId: this.runId,
      marketId: this.options.market.id,
      seed: this.seed,
      currentDay: parsed.currentDay,
      completed: parsed.completed,
      stateJson: JSON.stringify(parsed)
    });
    this.state = parsed;
  }

  private scalarCount(query: string, ...parameters: string[]): number {
    const row = this.options.database.db.prepare(query).get(...parameters) as
      | { count: number | bigint }
      | undefined;
    if (!row) throw new Error('Market replay aggregate query returned no count.');
    return Number(row.count);
  }

  private countBy(values: string[]): Record<string, number> {
    const result: Record<string, number> = {};
    for (const value of values) result[value] = (result[value] ?? 0) + 1;
    return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right)));
  }
}
