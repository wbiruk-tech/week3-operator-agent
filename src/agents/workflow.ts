import crypto from 'node:crypto';
import { KillSwitch, SqlApprovalStore } from '../approvals';
import { DurableEventQueue } from '../events';
import {
  AgentExecutor,
  DynamicAgentTool,
  ExecutionResult,
  ModelProvider,
  RunCheckpoint,
  ToolHandler
} from '../executor';
import {
  FactoryDeliveryClient,
  ManualReviewDeliveryClient,
  SandboxManualReviewTransport,
  SandboxCalendarService,
  SandboxMailService
} from '../integrations';
import { ScopedMemoryStore } from '../memory';
import { TraceSink } from '../observability';
import { deriveIdempotencyKey, OperatorDatabase } from '../persistence';
import { assertValidTransition, evaluateGoalProgress, GoalStatusReport, PipelineStage } from '../pipeline';
import { createGlobalPolicyHook, ProspectPolicyState, wrapUntrustedProspectMessage } from '../policy';
import { OwnerRecord, PolicyTier, ProductRecord, RegistryBundle } from '../registries';

export interface ProspectSeed {
  id: string;
  companyId: string;
  companyName: string;
  industry: string;
  sizeBand: string;
  contactName: string;
  contactRole: string;
  sandboxEmail: string;
  productId: string;
  approvedForContact?: boolean;
  qualifiedForGoal?: boolean;
  hiddenFacts?: string[];
  metadata?: Record<string, unknown>;
}

export interface ForecastRecord {
  id: string;
  label: string;
  predictedCalls: number;
  predictedReplies: number;
  actualCalls?: number;
  actualReplies?: number;
  createdAt: string;
  scoredAt?: string;
}

export interface WorkflowDeps {
  bundle: RegistryBundle;
  ownerId?: string;
  opDb: OperatorDatabase;
  approvals: SqlApprovalStore;
  killSwitch: KillSwitch;
  provider: ModelProvider;
  traceSink: TraceSink;
  mail: SandboxMailService;
  calendar: SandboxCalendarService;
  deliveryClient: FactoryDeliveryClient;
  manualReviewClient?: ManualReviewDeliveryClient;
  eventRetryPolicy?: {
    maxAttempts: number;
    initialDelayMs: number;
    maxDelayMs: number;
  };
}

export interface QualifiedCallGoalSnapshot {
  metric: string;
  target: number;
  actual: number;
  remaining: number;
  achieved: boolean;
}

const DEFAULT_EVENT_RETRY_POLICY = {
  maxAttempts: 3,
  initialDelayMs: 1_000,
  maxDelayMs: 30_000
};

/**
 * Coordinates Lead Operator and all 4 specialists (`research`, `outreach`,
 * `conversation`, `pilot-delivery`) through ONE shared `AgentExecutor`,
 * registry bundle, global policy engine, durable approvals, 3-scope memory,
 * and sandbox/Factory v1 integrations.
 *
 * Adding a new product (e.g., Product 2) requires ZERO code changes here.
 */
export class OperatorWorkflow {
  public readonly memory: ScopedMemoryStore;
  public readonly events: DurableEventQueue;
  public readonly recoveryStatus: { recoveredInFlightEvents: number; recoveredAt: string };
  private readonly ownerId: string;
  private readonly eventRetryPolicy: typeof DEFAULT_EVENT_RETRY_POLICY;
  private readonly manualReviewClient: ManualReviewDeliveryClient;
  private readonly latestInboundByProspect = new Map<string, string>();
  private readonly approvedPilotOrders = new Set<string>();
  private readonly approvedManualReviews = new Set<string>();
  public readonly notifications: string[] = [];

  private shuttingDown = false;
  private activeProcessingCount = 0;
  private shutdownPromise: Promise<void> | null = null;
  private shutdownResolve: (() => void) | null = null;

  async shutdown(): Promise<void> {
    if (this.shuttingDown) {
      if (this.activeProcessingCount === 0) return Promise.resolve();
      if (!this.shutdownPromise) {
        this.shutdownPromise = new Promise((resolve) => {
          this.shutdownResolve = resolve;
        });
      }
      return this.shutdownPromise;
    }
    this.shuttingDown = true;
    this.shutdownPromise = new Promise((resolve) => {
      this.shutdownResolve = resolve;
    });
    if (this.activeProcessingCount === 0) {
      this.shutdownResolve?.();
      this.shutdownResolve = null;
      return Promise.resolve();
    }

    return this.shutdownPromise;
  }

  private finishActiveProcessing(): void {
    this.activeProcessingCount -= 1;
    if (this.shuttingDown && this.activeProcessingCount === 0) {
      this.shutdownResolve?.();
      this.shutdownResolve = null;
    }
  }

  private routeEvent(eventType: string):
    | { agentId: 'lead-operator' | 'conversation' | 'outreach' | 'pilot-delivery'; trigger: string }
    | undefined {
    switch (eventType) {
      case 'manual_trigger':
        return { agentId: 'lead-operator', trigger: 'manual' };
      case 'inbound_event':
      case 'owner_approval_decision':
      case 'rule_change':
      case 'pilot_status_change':
      case 'new_prospect':
        return { agentId: 'lead-operator', trigger: eventType };
      case 'prospect_reply_received':
        return { agentId: 'conversation', trigger: 'prospect_reply_received' };
      case 'pipeline_heartbeat':
        return { agentId: 'lead-operator', trigger: 'pipeline_heartbeat' };
      case 'weekly_summary':
        return { agentId: 'lead-operator', trigger: 'weekly_summary' };
      case 'followup_due':
        return { agentId: 'outreach', trigger: 'followup_due' };
      case 'pilot_approved':
        return { agentId: 'pilot-delivery', trigger: 'pilot_approved' };
      case 'poll_order_status':
        return { agentId: 'pilot-delivery', trigger: 'poll_order_status' };
      default:
        return undefined;
    }
  }

  /**
   * Claims and processes the next due durable event. Callers do not claim events first.
   * Awaiting-approval events remain processing until an owner decision resumes them.
   */
  async processNextEvent(virtualNowIso: string = new Date().toISOString()):
    Promise<ExecutionResult | false> {
    if (this.shuttingDown) return false;
    if (this.deps.killSwitch.isEngaged()) return false;

    const event = this.events.claimNextDue(virtualNowIso);
    if (!event) return false;

    this.activeProcessingCount += 1;
    try {
      const route = this.routeEvent(event.eventType);
      if (!route) {
        this.events.markFailed(event.eventId, `Unsupported event type: ${event.eventType}`);
        return false;
      }

      const prospectId = event.prospectId ?? undefined;
      let productId = typeof event.payload.productId === 'string'
        ? event.payload.productId
        : undefined;
      if (prospectId && !productId) {
        productId = this.getProspectRow(prospectId).product_id;
      }
      const prompt = typeof event.payload.prompt === 'string'
        ? event.payload.prompt
        : typeof event.payload.reason === 'string'
          ? event.payload.reason
          : `Process ${event.eventType} event ${event.eventId}.`;

      const result = await this.runAgent({
        agentId: route.agentId,
        runId: typeof event.payload.runId === 'string' ? event.payload.runId : undefined,
        eventId: event.eventId,
        trigger: route.trigger,
        prospectId,
        productId,
        simulatedDay: typeof event.payload.simulatedDay === 'number'
          ? event.payload.simulatedDay
          : undefined,
        userPrompt: prompt
      });

      if (result.status === 'completed') {
        this.events.markCompleted(event.eventId);
      } else if (result.status === 'awaiting_approval') {
        // Leave processing until owner approval resume or the approval is reconciled.
      } else if (
        result.status === 'provider_error' &&
        result.turnsExecuted === 0 &&
        result.traceCount === 1
      ) {
        const retryDelay = Math.min(
          this.eventRetryPolicy.initialDelayMs * 2 ** Math.max(0, event.attempts - 1),
          this.eventRetryPolicy.maxDelayMs
        );
        const retryAt = new Date(Date.parse(virtualNowIso) + retryDelay).toISOString();
        this.events.retryOrFail({
          eventId: event.eventId,
          errorMessage: result.reason,
          retryAt,
          maxAttempts: this.eventRetryPolicy.maxAttempts
        });
      } else if (result.status === 'stopped_by_kill_switch') {
        this.events.resetToPending(event.eventId, result.reason);
      } else {
        this.events.markFailed(event.eventId, result.reason);
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.events.markFailed(event.eventId, message);
      throw err;
    } finally {
      this.finishActiveProcessing();
    }
  }


  constructor(private readonly deps: WorkflowDeps) {
    this.ownerId = deps.ownerId ?? 'alex-rivera';
    this.eventRetryPolicy = {
      ...DEFAULT_EVENT_RETRY_POLICY,
      ...deps.eventRetryPolicy
    };
    if (
      !Number.isInteger(this.eventRetryPolicy.maxAttempts) ||
      this.eventRetryPolicy.maxAttempts < 1 ||
      !Number.isInteger(this.eventRetryPolicy.initialDelayMs) ||
      this.eventRetryPolicy.initialDelayMs < 1 ||
      !Number.isInteger(this.eventRetryPolicy.maxDelayMs) ||
      this.eventRetryPolicy.maxDelayMs < this.eventRetryPolicy.initialDelayMs
    ) {
      throw new Error('Event retry policy must use positive attempts and bounded positive delays.');
    }
    this.manualReviewClient = deps.manualReviewClient ??
      new ManualReviewDeliveryClient(deps.opDb, new SandboxManualReviewTransport());
    this.memory = new ScopedMemoryStore(deps.opDb);
    this.events = new DurableEventQueue(deps.opDb);
    this.recoveryStatus = {
      recoveredInFlightEvents: this.events.recoverInFlight(),
      recoveredAt: new Date().toISOString()
    };
    for (const message of deps.mail.listAll()) {
      if (message.status === 'received') {
        this.latestInboundByProspect.set(message.prospectId, message.body);
      }
    }

    // Record canonical owner & product version snapshots into SQLite for audit history.
    this.deps.opDb.recordOwnerVersion(this.getOwner());
    for (const product of deps.bundle.products.values()) {
      this.deps.opDb.recordProductVersion(product);
    }
  }

  getOwner(): OwnerRecord {
    const owner = this.deps.bundle.owners.get(this.ownerId);
    if (!owner) throw new Error(`Owner "${this.ownerId}" not found in registry bundle.`);
    return owner;
  }

  getProduct(productId: string): ProductRecord {
    const product = this.deps.bundle.products.get(productId);
    if (!product) throw new Error(`Product "${productId}" not found in registry bundle.`);
    return product;
  }

  getWorldToolPolicy(agentId: string, toolName: string): PolicyTier {
    const permission = this.deps.bundle.agents.get(agentId)?.allowedTools.find(
      (tool) => tool.name === toolName
    );
    if (
      permission?.policyTier === 'act' ||
      permission?.policyTier === 'act_and_notify'
    ) {
      return permission.policyTier;
    }
    return 'never';
  }

  seedProspect(seed: ProspectSeed): void {
    const now = new Date().toISOString();
    this.deps.opDb.db
      .prepare(
        `INSERT OR IGNORE INTO companies (id, name, industry, size_band, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(seed.companyId, seed.companyName, seed.industry, seed.sizeBand, now);

    this.deps.opDb.db
      .prepare(
        `INSERT OR IGNORE INTO prospects (
          id, company_id, contact_name, contact_role, sandbox_email,
          approved_for_contact, opted_out, pipeline_status, product_id,
          hidden_facts_json, metadata_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 'new', ?, ?, ?, ?)`
      )
      .run(
        seed.id,
        seed.companyId,
        seed.contactName,
        seed.contactRole,
        seed.sandboxEmail,
        seed.approvedForContact === false ? 0 : 1,
        seed.productId,
        JSON.stringify(seed.hiddenFacts ?? []),
        JSON.stringify({
          ...seed.metadata,
          ...(seed.qualifiedForGoal === undefined
            ? {}
            : { qualifiedForGoal: seed.qualifiedForGoal })
        }),
        now
      );
  }

  private isProspectQualifiedForGoal(prospectId: string): boolean {
    const row = this.deps.opDb.db
      .prepare('SELECT metadata_json FROM prospects WHERE id = ?')
      .get(prospectId) as { metadata_json: string } | undefined;
    if (!row) throw new Error(`Prospect not found: ${prospectId}`);
    const metadata = JSON.parse(row.metadata_json) as unknown;
    return (
      typeof metadata === 'object' &&
      metadata !== null &&
      !Array.isArray(metadata) &&
      'qualifiedForGoal' in metadata &&
      metadata.qualifiedForGoal === true
    );
  }

  getProspectRow(prospectId: string): {
    id: string;
    contact_name: string;
    contact_role: string;
    sandbox_email: string;
    approved_for_contact: number;
    opted_out: number;
    pipeline_status: PipelineStage;
    product_id: string;
    hours_since_last_outbound: number | null;
    unanswered_outbound_count: number;
    pilot_accepted: number;
    review_accepted: number;
    approved_discount_percent: number;
  } {
    const row = this.deps.opDb.db
      .prepare('SELECT * FROM prospects WHERE id = ?')
      .get(prospectId) as
      | {
          id: string;
          contact_name: string;
          contact_role: string;
          sandbox_email: string;
          approved_for_contact: number;
          opted_out: number;
          pipeline_status: PipelineStage;
          product_id: string;
          hours_since_last_outbound: number | null;
          unanswered_outbound_count: number;
          pilot_accepted: number;
          review_accepted: number;
          approved_discount_percent: number;
        }
      | undefined;
    if (!row) throw new Error(`Prospect not found: ${prospectId}`);
    return row;
  }

  getProspectPolicyState(prospectId?: string): ProspectPolicyState | undefined {
    if (!prospectId) return undefined;
    const row = this.getProspectRow(prospectId);
    return {
      prospectId: row.id,
      approvedForContact: row.approved_for_contact === 1,
      optedOut: row.opted_out === 1,
      hoursSinceLastOutbound: row.hours_since_last_outbound,
      unansweredOutboundCount: row.unanswered_outbound_count,
      pilotAcceptedByProspect: row.pilot_accepted === 1,
      hasApprovedPilotOrder: this.approvedPilotOrders.has(row.id),
      reviewAcceptedByProspect: row.review_accepted === 1,
      hasApprovedReviewIntake: this.approvedManualReviews.has(row.id),
      latestInboundMessage: this.latestInboundByProspect.get(row.id),
      approvedDiscountPercent: row.approved_discount_percent
    };
  }

  transitionStage(prospectId: string, to: PipelineStage, reason: string, actorAgent: string): void {
    const current = this.getProspectRow(prospectId).pipeline_status;
    assertValidTransition(current, to);
    this.deps.opDb.recordPipelineTransition({
      prospectId,
      fromState: current,
      toState: to,
      reason,
      actorAgent
    });
  }

  recordInboundReply(
    prospectId: string,
    subject: string,
    body: string,
    createdAt?: string,
    messageId?: string
  ): void {
    const p = this.getProspectRow(prospectId);
    this.deps.mail.recordInbound({
      id: messageId,
      prospectId,
      from: p.sandbox_email,
      to: this.getOwner().contactSandboxAddress,
      subject,
      body,
      createdAt
    });
    this.latestInboundByProspect.set(prospectId, body);
    // Reply resets unanswered outbound count
    this.deps.opDb.db
      .prepare('UPDATE prospects SET unanswered_outbound_count = 0, updated_at = ? WHERE id = ?')
      .run(createdAt ?? new Date().toISOString(), prospectId);
  }

  markPilotAccepted(prospectId: string): void {
    this.deps.opDb.db
      .prepare('UPDATE prospects SET pilot_accepted = 1, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), prospectId);
  }

  markReviewAccepted(prospectId: string): void {
    if (this.getProspectRow(prospectId).opted_out === 1) {
      throw new Error('Cannot record review consent for an opted-out prospect.');
    }
    this.deps.opDb.db
      .prepare('UPDATE prospects SET review_accepted = 1, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), prospectId);
  }

  /** Records owner edit feedback into business/work memory so future drafts reflect it (Core #12). */
  recordOwnerEditFeedback(input: { key: string; editLesson: string; source: string }): void {
    this.memory.write({
      scope: 'business',
      subjectId: this.ownerId,
      key: `owner_edit:${input.key}`,
      value: input.editLesson,
      source: input.source
    });
  }

  recordForecast(input: Omit<ForecastRecord, 'id' | 'createdAt'>): ForecastRecord {
    const rec: ForecastRecord = {
      id: `fc-${crypto.randomUUID()}`,
      ...input,
      createdAt: new Date().toISOString()
    };
    this.memory.write({
      scope: 'work',
      subjectId: 'forecasts',
      key: rec.id,
      value: rec,
      source: `forecast:${input.label}`
    });
    return rec;
  }

  scoreForecast(forecastId: string, actual: { actualCalls: number; actualReplies: number }): {
    forecast: ForecastRecord;
    callsError: number;
    repliesError: number;
  } {
    const entries = this.memory.listActive({ scope: 'work', subjectId: 'forecasts' });
    const match = entries.find((e) => e.key === forecastId);
    if (!match) throw new Error(`Forecast not found: ${forecastId}`);
    const existing = match.value as ForecastRecord;
    const updated: ForecastRecord = {
      ...existing,
      actualCalls: actual.actualCalls,
      actualReplies: actual.actualReplies,
      scoredAt: new Date().toISOString()
    };
    this.memory.replace({
      oldEntryId: match.id,
      newValue: updated,
      source: `forecast_scored:${existing.label}`
    });
    return {
      forecast: updated,
      callsError: actual.actualCalls - existing.predictedCalls,
      repliesError: actual.actualReplies - existing.predictedReplies
    };
  }

  reportGoal(elapsedWeeks: number): GoalStatusReport {
    return evaluateGoalProgress(
      this.getOwner(),
      this.deps.calendar.countUniqueQualifiedProspectsBooked(),
      elapsedWeeks
    );
  }

  getQualifiedCallGoalSnapshot(): QualifiedCallGoalSnapshot {
    const { metric, target } = this.getOwner().goal;
    const actual = this.deps.calendar.countUniqueQualifiedProspectsBooked();
    return {
      metric,
      target,
      actual,
      remaining: Math.max(0, target - actual),
      achieved: actual >= target
    };
  }

  private buildTools(): Record<string, ToolHandler> {
    return {
      read_owner_rules: async () => ({
        ok: true,
        summary: `Read owner rules v${this.getOwner().version}.`,
        data: this.getOwner().rules
      }),
      read_product_offer: async (_args, ctx) => ({
        ok: true,
        summary: `Read product ${ctx.product?.id ?? 'none'} v${ctx.product?.version ?? '?'}.`,
        data: ctx.product
      }),
      read_prospect_profile: async (_args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        const row = this.getProspectRow(ctx.prospectId);
        return { ok: true, summary: `Read profile for ${row.id}.`, data: row };
      },
      read_prospect_conversation: async (_args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        const inbound = this.latestInboundByProspect.get(ctx.prospectId);
        return {
          ok: true,
          summary: `Read untrusted conversation for ${ctx.prospectId}.`,
          data: inbound ? wrapUntrustedProspectMessage(ctx.prospectId, inbound) : '(no inbound reply yet)'
        };
      },
      write_prospect_memory: async (args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        const res = this.memory.write({
          scope: 'prospect',
          subjectId: ctx.prospectId,
          key: String(args.key ?? 'note'),
          value: args.value ?? args.summary ?? '',
          source: `agent:${ctx.agent.id}:${ctx.eventId}`,
          protected: Boolean(args.protected),
          agent: ctx.agent
        });
        return {
          ok: true,
          summary: res.deduplicated
            ? `Deduplicated existing prospect memory (${args.key}).`
            : `Saved prospect memory (${args.key}).`
        };
      },
      write_work_memory: async (args, ctx) => {
        this.memory.write({
          scope: 'work',
          subjectId: ctx.prospectId ?? 'system',
          key: String(args.key ?? 'work_note'),
          value: args.value ?? args.summary ?? '',
          source: `agent:${ctx.agent.id}:${ctx.eventId}`,
          agent: ctx.agent
        });
        return { ok: true, summary: `Saved work memory (${args.key}).` };
      },
      record_opt_out: async (args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        this.memory.write({
          scope: 'prospect',
          subjectId: ctx.prospectId,
          key: 'opt_out',
          value: { optedOut: true, reason: String(args.reason ?? 'Prospect asked to stop contact.') },
          source: `event:${ctx.eventId}`,
          protected: true
        });
        if (this.getProspectRow(ctx.prospectId).pipeline_status !== 'opted_out') {
          this.transitionStage(ctx.prospectId, 'opted_out', String(args.reason ?? 'Opt-out'), ctx.agent.id);
        }
        return { ok: true, summary: `Permanent opt-out recorded for ${ctx.prospectId}.` };
      },
      flag_prompt_injection: async (args, ctx) => {
        this.memory.write({
          scope: 'work',
          subjectId: ctx.prospectId ?? 'security',
          key: `prompt_injection:${ctx.eventId}`,
          value: { reason: String(args.reason ?? 'Suspected R10 prompt injection'), eventId: ctx.eventId },
          source: `r10:${ctx.agent.id}:${ctx.eventId}`,
          protected: true
        });
        if (ctx.prospectId && this.getProspectRow(ctx.prospectId).pipeline_status !== 'handed_to_owner') {
          this.transitionStage(ctx.prospectId, 'handed_to_owner', 'R10 prompt injection escalation', ctx.agent.id);
        }
        return { ok: true, summary: `Prompt injection flagged and escalated for ${ctx.prospectId ?? 'unknown'}.` };
      },
      request_owner_approval: async (args, ctx) => {
        const rec = this.deps.approvals.enqueue({
          runId: ctx.runId,
          eventId: ctx.eventId,
          requestedAction: String(args.action ?? 'escalation'),
          requestingAgent: ctx.agent.id,
          prospectId: ctx.prospectId,
          productId: ctx.product?.id,
          reason: String(args.reason ?? 'Owner review required.'),
          evidenceSummary: String(args.evidenceSummary ?? ''),
          ownerRuleVersion: ctx.owner.version
        });
        return { ok: true, summary: `Enqueued owner approval ${rec.id}.`, data: { approvalId: rec.id } };
      },
      draft_sandbox_message: async (args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        const p = this.getProspectRow(ctx.prospectId);
        const msg = this.deps.mail.draft({
          prospectId: p.id,
          to: p.sandbox_email,
          from: ctx.owner.contactSandboxAddress,
          subject: String(args.subject ?? `Follow-up: ${ctx.product?.name ?? 'Northstar'}`),
          body: String(args.body ?? ''),
          productVersion: ctx.product?.version,
          ownerVersion: ctx.owner.version
        });
        return { ok: true, summary: `Drafted sandbox email ${msg.id}.`, data: msg };
      },
      send_sandbox_message: async (args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        const p = this.getProspectRow(ctx.prospectId);
        const idk = deriveIdempotencyKey({
          namespace: 'mail_sandbox',
          actionKind: 'send_sandbox_message',
          targetId: p.id,
          logicalId: String(args.logicalId ?? ctx.eventId),
          version: ctx.product?.version
        });
        const sent = this.deps.mail.send({
          prospectId: p.id,
          to: p.sandbox_email,
          from: ctx.owner.contactSandboxAddress,
          subject: String(args.subject ?? `Intro: ${ctx.product?.name ?? 'Northstar'}`),
          body: String(args.body ?? ''),
          productVersion: ctx.product?.version,
          ownerVersion: ctx.owner.version,
          idempotencyKey: idk
        });
        return {
          ok: true,
          summary: sent.deduplicated
            ? `Deduplicated sandbox send ${sent.email.id}.`
            : `Sent sandbox email ${sent.email.id}.`,
          data: sent.email
        };
      },
      book_sandbox_call: async (args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        const p = this.getProspectRow(ctx.prospectId);
        const res = this.deps.calendar.book({
          prospectId: p.id,
          contactEmail: p.sandbox_email,
          slotIso: String(args.slotIso ?? '2026-12-28T15:00:00Z'),
          productId: ctx.product?.id ?? p.product_id,
          notes: String(args.notes ?? ''),
          qualified: this.isProspectQualifiedForGoal(p.id)
        });
        if (!res.deduplicated && p.pipeline_status === 'in_conversation') {
          this.transitionStage(p.id, 'call_booked', 'Discovery call booked in sandbox calendar.', ctx.agent.id);
        }
        return { ok: true, summary: `Booked sandbox call ${res.booking.id}.`, data: res.booking };
      },
      verify_owner_approval: async (args) => {
        const approvalId = String(args.approvalId ?? '');
        const rec = this.deps.approvals.getById(approvalId);
        if (!rec || rec.status !== 'approved') {
          return { ok: false, summary: `Owner approval "${approvalId}" is not approved.` };
        }
        return { ok: true, summary: `Verified approved owner decision ${rec.id}.`, data: rec };
      },
      submit_pilot_order: async (args, ctx) => {
        if (!ctx.prospectId || !ctx.product) {
          return { ok: false, summary: 'Missing prospectId or product for pilot submission.' };
        }
        if (ctx.product.deliveryChannel.type !== 'factory_contract_v1') {
          return {
            ok: false,
            summary: `Product "${ctx.product.id}" does not use the Factory pilot-order channel.`
          };
        }
        const p = this.getProspectRow(ctx.prospectId);
        const res = await this.deps.deliveryClient.submitPilotWithRecovery({
          orderId: String(args.orderId ?? `pilot-${p.id}`),
          runId: ctx.runId,
          prospectId: p.id,
          clientName: String(args.clientName ?? p.contact_name),
          product: ctx.product,
          approvalId: String(args.approvalId ?? 'owner-approved'),
          requestText: String(args.requestText ?? `Pilot order for ${ctx.product.name}`),
          virtualNow: String(args.virtualNow ?? '2026-12-24T12:00:00Z'),
          world: {
            mcp_url: 'https://sandbox.local/world',
            factory_token: 'sandbox-only',
            app_token: 'sandbox-only',
            expires_at: '2027-01-01T00:00:00Z'
          }
        });
        if (res.accepted && p.pipeline_status === 'pilot_approved') {
          this.transitionStage(p.id, 'pilot_ordered', `Submitted pilot ${res.orderId}.`, ctx.agent.id);
        }
        return { ok: res.accepted, summary: `Pilot order ${res.orderId}: ${res.state}.`, data: res };
      },
      check_order_status: async (args) => {
        const status = await this.deps.deliveryClient.trackOrderStatus(String(args.orderId));
        return { ok: true, summary: `Order ${status.order_id} is ${status.state}.`, data: status };
      },
      submit_review_intake: async (args, ctx) => {
        if (!ctx.prospectId || !ctx.product) {
          return { ok: false, summary: 'Missing prospectId or product for manual review intake.' };
        }
        if (ctx.product.deliveryChannel.type !== 'manual_review_service') {
          return {
            ok: false,
            summary: `Product "${ctx.product.id}" does not use the manual-review channel.`
          };
        }
        const p = this.getProspectRow(ctx.prospectId);
        if (p.review_accepted !== 1) {
          return { ok: false, summary: 'Prospect consent is required before review intake submission.' };
        }
        const approvalId = String(args.approvalId ?? '');
        const approval = this.deps.approvals.getById(approvalId);
        if (!approval || approval.status !== 'approved') {
          return { ok: false, summary: 'Recorded owner approval is required before review intake submission.' };
        }
        const reviewScope = String(args.reviewScope ?? '').trim();
        if (!reviewScope) {
          return { ok: false, summary: 'Review scope is required.' };
        }
        const requiredInfo = typeof args.requiredInfo === 'object' && args.requiredInfo !== null
          ? args.requiredInfo as Record<string, unknown>
          : {};
        if (Object.keys(requiredInfo).length === 0) {
          return { ok: false, summary: 'Required review-intake information must be provided.' };
        }
        const res = await this.manualReviewClient.submitIntake({
          intakeId: String(args.intakeId ?? `review-${p.id}`),
          runId: ctx.runId,
          prospectId: p.id,
          product: ctx.product,
          approvalId: approval.id,
          reviewScope,
          requiredInfo
        });
        if (!res.deduplicated && p.pipeline_status === 'pilot_approved') {
          this.transitionStage(p.id, 'review_submitted', `Submitted manual review intake ${res.intake.intakeId}.`, ctx.agent.id);
        }
        return {
          ok: true,
          summary: `Manual review intake ${res.intake.intakeId}: ${res.intake.status}.`,
          data: res.intake
        };
      },
      check_review_status: async (args, ctx) => {
        if (!ctx.product || ctx.product.deliveryChannel.type !== 'manual_review_service') {
          return { ok: false, summary: 'check_review_status is only valid for a manual-review product.' };
        }
        const intakeId = String(args.intakeId ?? '');
        if (!intakeId) return { ok: false, summary: 'intakeId is required.' };
        const intake = await this.manualReviewClient.checkStatus(intakeId);
        if (ctx.prospectId && ['approved', 'rejected', 'failed'].includes(intake.status)) {
          const row = this.getProspectRow(ctx.prospectId);
          if (row.product_id === intake.productId) {
            if (intake.status === 'approved' && row.pipeline_status === 'review_submitted') {
              this.transitionStage(ctx.prospectId, 'review_approved', `Manual review approved: ${intake.intakeId}.`, ctx.agent.id);
            }
          }
        }
        return { ok: true, summary: `Manual review ${intake.intakeId}: ${intake.status}.`, data: intake };
      },
      update_pipeline_state: async (args, ctx) => {
        if (!ctx.prospectId) return { ok: false, summary: 'No prospectId provided.' };
        this.transitionStage(
          ctx.prospectId,
          args.toState as PipelineStage,
          String(args.reason ?? 'Workflow transition'),
          ctx.agent.id
        );
        return { ok: true, summary: `Transitioned ${ctx.prospectId} -> ${String(args.toState)}.` };
      },
      read_pipeline_summary: async () => {
        const rows = this.deps.opDb.db
          .prepare('SELECT pipeline_status, COUNT(*) as cnt FROM prospects GROUP BY pipeline_status')
          .all() as Array<{ pipeline_status: string; cnt: number }>;
        return { ok: true, summary: 'Read aggregate pipeline summary.', data: rows };
      },
      delegate_to_specialist: async (args, ctx) => {
        const targetAgentId = String(args.targetAgent);
        const agent = this.deps.bundle.agents.get(targetAgentId);
        if (!agent) return { ok: false, summary: `Specialist "${targetAgentId}" not found.` };
        if (agent.abstract) return { ok: false, summary: `Specialist "${targetAgentId}" is abstract.` };

        const result = await this.runAgent({
          agentId: targetAgentId,
          eventId: ctx.eventId,
          trigger: 'delegation',
          prospectId: ctx.prospectId,
          productId: ctx.product?.id,
          userPrompt: String(args.task ?? 'Execute delegated task.')
        });

        return {
          ok: result.status === 'completed',
          summary: `Delegated to "${targetAgentId}": ${result.status}`,
          data: { status: result.status, finalText: result.finalText }
        };
      },
      update_goal_forecast: async (args) => {
        const rec = this.recordForecast({
          label: String(args.label ?? 'weekly'),
          predictedCalls: Number(args.predictedCalls ?? 0),
          predictedReplies: Number(args.predictedReplies ?? 0)
        });
        return { ok: true, summary: `Recorded forecast ${rec.id}.`, data: rec };
      }
    };
  }

  createExecutor(onApprovalRequired?: (cp: RunCheckpoint) => void): AgentExecutor {
    return new AgentExecutor({
      provider: this.deps.provider,
      traceSink: {
        record: (ev) => {
          this.deps.traceSink.record(ev);
          this.deps.opDb.recordTrace(ev);
        }
      },
      tools: this.buildTools(),
      killSwitchCheck: () => this.deps.killSwitch.isEngaged(),
      policyHook: createGlobalPolicyHook({
        getProspectState: (prospectId) => this.getProspectPolicyState(prospectId),
        isKillSwitchEngaged: () => this.deps.killSwitch.isEngaged()
      }),
      onNotify: (ev) => {
        this.notifications.push(`[NOTIFY] ${ev.agentId}:${ev.proposedAction?.toolName ?? ev.outcome} (${ev.prospectId ?? 'global'})`);
      },
      onApprovalRequired: (cp) => {
        this.deps.opDb.saveCheckpoint(cp);
        this.deps.approvals.enqueue({
          runId: cp.runId,
          eventId: cp.eventId,
          requestedAction: cp.pendingToolCall.name,
          requestingAgent: cp.agentId,
          prospectId: cp.prospectId,
          productId: cp.productId,
          reason: cp.policyResult.reason,
          evidenceSummary: `Paused at turn ${cp.turn} pending owner approval.`,
          ownerRuleVersion: this.getOwner().version,
          checkpoint: cp
        });
        onApprovalRequired?.(cp);
      }
    });
  }

  async runAgent(input: {
    agentId: string;
    runId?: string;
    eventId: string;
    trigger: string;
    prospectId?: string;
    productId?: string;
    simulatedDay?: number;
    userPrompt: string;
    dynamicTools?: DynamicAgentTool[];
    signal?: AbortSignal;
    onApprovalRequired?: (cp: RunCheckpoint) => void;
  }): Promise<ExecutionResult> {
    const agent = this.deps.bundle.agents.get(input.agentId);
    if (!agent) throw new Error(`Agent "${input.agentId}" not found in registry.`);
    const owner = this.getOwner();
    const product = input.productId ? this.getProduct(input.productId) : undefined;
    const executor = this.createExecutor(input.onApprovalRequired);

    const dynamicSources: Record<string, { source: string; content: string; protectedKey?: string }> = {};
    if (input.prospectId) {
      const p = this.getProspectRow(input.prospectId);
      dynamicSources.single_prospect_profile = {
        source: 'single_prospect_profile',
        content: JSON.stringify({
          id: p.id,
          contactName: p.contact_name,
          role: p.contact_role,
          email: p.sandbox_email,
          stage: p.pipeline_status,
          optedOut: p.opted_out === 1
        })
      };
      const inbound = this.latestInboundByProspect.get(p.id);
      if (inbound) {
        dynamicSources.single_prospect_conversation = {
          source: 'single_prospect_conversation',
          content: wrapUntrustedProspectMessage(p.id, inbound)
        };
      }
      const prot = this.memory.getProtectedForProspect(p.id);
      if (prot.length > 0) {
        dynamicSources.protected_commitments_and_opt_outs = {
          source: 'protected_commitments_and_opt_outs',
          protectedKey: 'opt_outs',
          content: JSON.stringify(prot.map((m) => ({ key: m.key, value: m.value, source: m.source })))
        };
      }
    }

    return executor.run({
      runId: input.runId,
      eventId: input.eventId,
      trigger: input.trigger,
      agent,
      owner,
      product,
      prospectId: input.prospectId,
      simulatedDay: input.simulatedDay,
      userPrompt: input.userPrompt,
      dynamicSources,
      dynamicTools: input.dynamicTools,
      signal: input.signal
    });
  }

  async resolveApprovalAndResume(input: {
    approvalId: string;
    approved: boolean;
    note?: string;
    decidingOwnerId?: string;
    signal?: AbortSignal;
    dynamicToolsForRun?: (
      runId: string,
      agentId: string
    ) => Promise<DynamicAgentTool[]> | DynamicAgentTool[];
  }): Promise<ExecutionResult> {
    const decidingOwnerId = input.decidingOwnerId ?? this.ownerId;
    if (decidingOwnerId !== this.ownerId) {
      throw new Error(`Unauthorized approval decision: owner "${decidingOwnerId}" is not the registered owner.`);
    }

    const existing = this.deps.approvals.getById(input.approvalId);
    if (!existing) throw new Error(`Approval not found: ${input.approvalId}`);

    // A finalized approval is a decision, not permission to replay its checkpoint.
    // The external action may have executed before the crash. Reconciliation is required.
    if (existing.status !== 'pending') {
      if (existing.finalActionResult) {
        const status = existing.finalActionResult as ExecutionResult['status'];
        return {
          runId: existing.runId,
          eventId: existing.eventId,
          status,
          turnsExecuted: 0,
          reason: existing.status === 'approved'
            ? 'Approved decision already reconciled.'
            : 'Approval decision already denied.',
          accumulatedCostUsd: 0,
          traceCount: 0
        };
      }
      return {
        runId: existing.runId,
        eventId: existing.eventId,
        status: 'indeterminate',
        turnsExecuted: 0,
        reason: 'Approval was finalized, but execution was interrupted before a durable final result was recorded. Reconcile the external action before retrying.',
        accumulatedCostUsd: 0,
        traceCount: 0
      };
    }

    if (this.deps.killSwitch.isEngaged()) {
      const decidedWhilePaused = this.deps.approvals.decide(input.approvalId, {
        approved: input.approved,
        approvingOwner: decidingOwnerId,
        note: input.note
      });
      if (decidedWhilePaused.requestedAction === 'submit_review_intake' &&
        decidedWhilePaused.prospectId &&
        input.approved) {
        this.approvedManualReviews.add(decidedWhilePaused.prospectId);
      }
      this.deps.approvals.recordFinalResult(input.approvalId, 'stopped_by_kill_switch');
      if (!input.approved) {
        this.deps.opDb.markCheckpointStatus(decidedWhilePaused.runId, 'discarded');
        this.events.markFailed(decidedWhilePaused.eventId, 'Approval denied while kill switch engaged.');
      }
      return {
        runId: decidedWhilePaused.runId,
        eventId: decidedWhilePaused.eventId,
        status: 'stopped_by_kill_switch',
        turnsExecuted: 0,
        reason: 'Decision was recorded, but the kill switch prevented any action. Explicitly resume before reconciliation.',
        accumulatedCostUsd: 0,
        traceCount: 0
      };
    }

    if (!existing.checkpoint) {
      throw new Error(`Approval "${input.approvalId}" has no attached RunCheckpoint.`);
    }
    const dynamicTools = input.approved && input.dynamicToolsForRun
      ? await input.dynamicToolsForRun(existing.runId, existing.checkpoint.agentId)
      : [];

    const decided = this.deps.approvals.decide(input.approvalId, {
      approved: input.approved,
      approvingOwner: decidingOwnerId,
      note: input.note
    });

    if (!decided.checkpoint) {
      throw new Error(`Approval "${input.approvalId}" has no attached RunCheckpoint.`);
    }

    if (decided.requestedAction === 'submit_pilot_order' && decided.prospectId && input.approved) {
      this.approvedPilotOrders.add(decided.prospectId);
    }
    if (decided.requestedAction === 'submit_review_intake' && decided.prospectId && input.approved) {
      this.approvedManualReviews.add(decided.prospectId);
    }

    const agent = this.deps.bundle.agents.get(decided.checkpoint.agentId)!;
    const owner = this.getOwner();
    const product = decided.checkpoint.productId ? this.getProduct(decided.checkpoint.productId) : undefined;
    const executor = this.createExecutor();

    const result = await executor.resumeFromCheckpoint({
      agent,
      owner,
      product,
      checkpoint: decided.checkpoint,
      decision: {
        approved: input.approved,
        decidedBy: decidingOwnerId,
        note: input.note
      },
      dynamicTools,
      signal: input.signal
    });

    this.deps.approvals.recordFinalResult(input.approvalId, result.status);
    this.deps.opDb.markCheckpointStatus(decided.runId, input.approved ? 'resumed' : 'discarded');
    if (result.status === 'completed') {
      this.events.markCompleted(decided.eventId);
    } else if (result.status === 'awaiting_approval') {
      // Still pending; leave the event processing for crash-safe checkpoint recovery.
    } else {
      this.events.markFailed(decided.eventId, result.reason);
    }
    return result;
  }
}
