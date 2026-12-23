import fs from 'node:fs';
import path from 'node:path';
import { PolicyTier } from '../registries';

export type CostSource = 'measured' | 'estimated' | 'zero_mock';

export type TraceOutcome =
  | 'completed'
  | 'tool_executed'
  | 'awaiting_approval'
  | 'approval_granted'
  | 'approval_denied'
  | 'blocked_by_policy'
  | 'stopped_by_kill_switch'
  | 'budget_exceeded'
  | 'tool_error'
  | 'provider_error';

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface TraceEvent {
  runId: string;
  eventId: string;
  timestamp: string;
  agentId: string;
  agentVersion: string;
  trigger: string;
  prospectId?: string;
  simulatedDay?: number;
  contextSources: string[];
  contextTokensEstimated: number;
  model: string;
  provider: 'mock' | 'openrouter';
  usage: TokenUsage | null;
  costUsd: number | null;
  costSource: CostSource;
  proposedAction: {
    toolName: string;
    args: unknown;
  } | null;
  policyResult: {
    tier: PolicyTier;
    reason: string;
  } | null;
  approvalDecision: {
    approved: boolean;
    decidedBy: string;
    note?: string;
  } | null;
  toolResult: {
    ok: boolean;
    summary: string;
  } | null;
  reasoningSummary: string;
  outcome: TraceOutcome;
}

export interface TraceSink {
  record(event: TraceEvent): void;
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:or-v1-)?[A-Za-z0-9_-]{12,}\b/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
  /(api[_-]?key|secret|password|token)(["']?\s*[:=]\s*["']?)([^"',\s}]+)/gi
];

/** Redacts secret-like substrings before writing traces to disk. */
export function redactSecrets(input: string, extraSecrets: string[] = []): string {
  let out = input;
  for (const s of extraSecrets) {
    if (s && s.length >= 8) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(SECRET_PATTERNS[0], '[REDACTED_KEY]');
  out = out.replace(SECRET_PATTERNS[1], 'Bearer [REDACTED]');
  out = out.replace(SECRET_PATTERNS[2], '$1$2[REDACTED]');
  return out;
}

export class JsonlTraceWriter implements TraceSink {
  private readonly extraSecrets: string[];

  constructor(private readonly filePath: string, extraSecrets: string[] = []) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.extraSecrets = extraSecrets.filter((s) => s.length >= 8);
    const envKey = process.env.OPENROUTER_API_KEY?.trim();
    if (envKey && envKey !== 'your-openrouter-api-key-here' && envKey.length >= 8) {
      this.extraSecrets.push(envKey);
    }
  }

  record(event: TraceEvent): void {
    const line = redactSecrets(JSON.stringify(event), this.extraSecrets);
    fs.appendFileSync(this.filePath, `${line}\n`, 'utf8');
  }
}

export class InMemoryTraceSink implements TraceSink {
  public readonly events: TraceEvent[] = [];

  record(event: TraceEvent): void {
    this.events.push(event);
  }
}

export interface TraceCostSummary {
  totalEvents: number;
  modelCalls: number;
  toolCalls: number;
  failedOperations: number;
  measuredCostUsd: number;
  estimatedCostUsd: number;
  zeroMockEvents: number;
  unknownCostModelCalls: number;
  costByAgent: Record<string, { measuredUsd: number; estimatedUsd: number; modelCalls: number; toolCalls: number }>;
  costByProspect: Record<string, { measuredUsd: number; estimatedUsd: number; events: number }>;
  costByDay: Record<string, { measuredUsd: number; estimatedUsd: number; events: number }>;
}

/**
 * Reconciles trace records into honest cost and activity totals.
 * Measured provider billing and local estimates are kept strictly separate.
 */
export function summarizeTraces(events: TraceEvent[]): TraceCostSummary {
  const summary: TraceCostSummary = {
    totalEvents: events.length,
    modelCalls: 0,
    toolCalls: 0,
    failedOperations: 0,
    measuredCostUsd: 0,
    estimatedCostUsd: 0,
    zeroMockEvents: 0,
    unknownCostModelCalls: 0,
    costByAgent: {},
    costByProspect: {},
    costByDay: {}
  };

  for (const ev of events) {
    const agentBucket = (summary.costByAgent[ev.agentId] ??= {
      measuredUsd: 0,
      estimatedUsd: 0,
      modelCalls: 0,
      toolCalls: 0
    });

    const isModelCall = ev.usage !== null || ev.proposedAction !== null || ev.outcome === 'completed';
    if (isModelCall) {
      summary.modelCalls += 1;
      agentBucket.modelCalls += 1;
    }
    if (ev.toolResult !== null) {
      summary.toolCalls += 1;
      agentBucket.toolCalls += 1;
    }
    if (
      ev.outcome === 'tool_error' ||
      ev.outcome === 'provider_error' ||
      ev.outcome === 'blocked_by_policy'
    ) {
      summary.failedOperations += 1;
    }

    const cost = ev.costUsd ?? 0;
    if (ev.costSource === 'measured' && ev.costUsd !== null) {
      summary.measuredCostUsd += cost;
      agentBucket.measuredUsd += cost;
    } else if (ev.costSource === 'estimated' && ev.costUsd !== null) {
      summary.estimatedCostUsd += cost;
      agentBucket.estimatedUsd += cost;
    } else if (ev.costSource === 'zero_mock') {
      summary.zeroMockEvents += 1;
    } else if (isModelCall) {
      summary.unknownCostModelCalls += 1;
    }

    if (ev.prospectId) {
      const pBucket = (summary.costByProspect[ev.prospectId] ??= {
        measuredUsd: 0,
        estimatedUsd: 0,
        events: 0
      });
      pBucket.events += 1;
      if (ev.costSource === 'measured' && ev.costUsd !== null) pBucket.measuredUsd += cost;
      if (ev.costSource === 'estimated' && ev.costUsd !== null) pBucket.estimatedUsd += cost;
    }

    if (ev.simulatedDay !== undefined) {
      const dayKey = `day-${ev.simulatedDay}`;
      const dBucket = (summary.costByDay[dayKey] ??= {
        measuredUsd: 0,
        estimatedUsd: 0,
        events: 0
      });
      dBucket.events += 1;
      if (ev.costSource === 'measured' && ev.costUsd !== null) dBucket.measuredUsd += cost;
      if (ev.costSource === 'estimated' && ev.costUsd !== null) dBucket.estimatedUsd += cost;
    }
  }

  return summary;
}
