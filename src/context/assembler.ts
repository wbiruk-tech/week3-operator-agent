import { OwnerRecord, ProductRecord, ResolvedAgentRecord } from '../registries';

export interface ContextSection {
  source: string;
  content: string;
  /** Entries tagged as protected (e.g. opt_outs, commitments) can NEVER be dropped by compaction. */
  protectedKey?: string;
  /** Optional ISO timestamp used for oldest-first compaction of non-protected sections. */
  timestamp?: string;
  /** Optional authoritative version tag for shared registry facts. */
  version?: string;
}

export interface AssembledContext {
  agentId: string;
  agentVersion: string;
  sections: ContextSection[];
  includedSources: string[];
  excludedSources: string[];
  protectedKeysPresent: string[];
  estimatedTokens: number;
  maxTokens: number;
  compactedCount: number;
  renderedText: string;
}

export class ContextBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextBudgetExceededError';
  }
}

/** Conservative char-to-token heuristic (explicitly estimated, never billed tokens). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function renderSection(s: ContextSection): string {
  const meta = [
    s.version ? `v=${s.version}` : null,
    s.protectedKey ? `protected=${s.protectedKey}` : null,
    s.timestamp ? `t=${s.timestamp}` : null
  ]
    .filter(Boolean)
    .join(' ');
  const header = meta ? `### [${s.source}] (${meta})` : `### [${s.source}]`;
  return `${header}\n${s.content}`;
}

export interface AssembleContextInput {
  agent: ResolvedAgentRecord;
  owner: OwnerRecord;
  product?: ProductRecord;
  /** Extra dynamic sections supplied by callers (prospect profile, conversation, pipeline, etc.). */
  dynamicSources?: Record<string, ContextSection | ContextSection[]>;
}

/**
 * Single-source-of-truth context assembler driven directly by `agent.contextRecipe`.
 *
 * Guarantees:
 * - Shared facts (owner record, rules, active product & prices) are injected straight from
 *   canonical registry objects with version tags — never duplicated from stale prompt copies.
 * - Any source in `contextRecipe.excludeSources` is strictly excluded.
 * - Only sources listed in `contextRecipe.includeSources` (plus protected sections) enter context.
 * - Compaction trims oldest non-protected sections first and NEVER drops protected keys.
 * - If protected sections alone exceed `maxTokens`, throws ContextBudgetExceededError rather
 *   than silently dropping opt-outs, commitments, prices, or rules.
 */
export function assembleContext(input: AssembleContextInput): AssembledContext {
  const { agent, owner, product, dynamicSources = {} } = input;
  const recipe = agent.contextRecipe;
  const excludeSet = new Set(recipe.excludeSources);
  const protectedSet = new Set(recipe.protectedKeys);
  const includeSet = new Set(recipe.includeSources);

  const collected: ContextSection[] = [];
  const excludedSources: string[] = [];

  // 1. Canonical registry sources (single source of truth)
  if (includeSet.has('owner_record') && !excludeSet.has('owner_record')) {
    collected.push({
      source: 'owner_record',
      protectedKey: protectedSet.has('owner_rules') ? 'owner_record' : undefined,
      version: owner.version,
      content: JSON.stringify({
        id: owner.id,
        name: owner.name,
        businessName: owner.businessName,
        goal: owner.goal,
        approvalLimits: owner.approvalLimits,
        tone: owner.tone
      })
    });
  } else if (excludeSet.has('owner_record')) {
    excludedSources.push('owner_record');
  }

  if (includeSet.has('owner_rules') && !excludeSet.has('owner_rules')) {
    collected.push({
      source: 'owner_rules',
      protectedKey: 'owner_rules',
      version: owner.version,
      content: JSON.stringify(
        owner.rules.map((r) => ({
          id: r.id,
          number: r.number,
          title: r.title,
          policyTier: r.policyTier,
          statement: r.statement,
          version: r.version,
          effectiveFrom: r.effectiveFrom
        }))
      )
    });
  } else if (excludeSet.has('owner_rules')) {
    excludedSources.push('owner_rules');
  }

  if (product && includeSet.has('active_product_record') && !excludeSet.has('active_product_record')) {
    collected.push({
      source: 'active_product_record',
      protectedKey: 'product_prices',
      version: product.version,
      content: JSON.stringify({
        id: product.id,
        name: product.name,
        status: product.status,
        pricing: product.pricing,
        supportedClaims: product.claims.filter((c) => c.status === 'supported' && c.evidenceRefs.length > 0),
        limitations: product.limitations,
        deliveryChannel: product.deliveryChannel,
        capacity: product.capacity
      })
    });
  } else if (excludeSet.has('active_product_record')) {
    excludedSources.push('active_product_record');
  }

  // 2. Dynamic caller-provided sources, gated by includeSources & excludeSources
  for (const [sourceKey, value] of Object.entries(dynamicSources)) {
    const items = Array.isArray(value) ? value : [value];
    if (excludeSet.has(sourceKey)) {
      excludedSources.push(sourceKey);
      continue;
    }
    const isAllowed = includeSet.has(sourceKey);
    for (const item of items) {
      const isProtected = item.protectedKey !== undefined && protectedSet.has(item.protectedKey);
      if (!isAllowed && !isProtected) {
        if (!excludedSources.includes(sourceKey)) excludedSources.push(sourceKey);
        continue;
      }
      collected.push(item);
    }
  }

  // 3. Compact non-protected sections if over token budget (oldest first)
  let kept = [...collected];
  let compactedCount = 0;

  const computeTotal = (sections: ContextSection[]): number => {
    const text = sections.map(renderSection).join('\n\n');
    return estimateTokens(text);
  };

  const markerSection = (count: number): ContextSection => ({
    source: 'compaction_notice',
    content: `[COMPACTED: ${count} earlier non-protected section(s) omitted to fit maxTokens=${recipe.maxTokens}. Protected keys were preserved.]`
  });

  while (computeTotal(compactedCount > 0 ? [...kept, markerSection(compactedCount)] : kept) > recipe.maxTokens) {
    // Find oldest non-protected candidate index
    let candidateIdx = -1;
    let oldestTime = Infinity;
    for (let i = 0; i < kept.length; i++) {
      const sec = kept[i];
      const isProtected =
        (sec.protectedKey !== undefined && protectedSet.has(sec.protectedKey)) ||
        sec.protectedKey === 'owner_record';
      if (isProtected) continue;
      const t = sec.timestamp ? Date.parse(sec.timestamp) : 0;
      const score = Number.isNaN(t) ? 0 : t;
      if (candidateIdx === -1 || score < oldestTime) {
        candidateIdx = i;
        oldestTime = score;
      }
    }

    if (candidateIdx === -1) {
      const protectedTokens = computeTotal(kept);
      throw new ContextBudgetExceededError(
        `Protected context alone (${protectedTokens} est. tokens) exceeds maxTokens (${recipe.maxTokens}) for agent "${agent.id}". Refusing to drop protected keys.`
      );
    }

    kept.splice(candidateIdx, 1);
    compactedCount += 1;
  }

  if (compactedCount > 0) {
    kept.push(markerSection(compactedCount));
  }

  const renderedText = kept.map(renderSection).join('\n\n');
  const includedSources = Array.from(new Set(kept.map((s) => s.source)));
  const protectedKeysPresent = Array.from(
    new Set(kept.map((s) => s.protectedKey).filter((k): k is string => Boolean(k)))
  );

  return {
    agentId: agent.id,
    agentVersion: agent.version,
    sections: kept,
    includedSources,
    excludedSources: Array.from(new Set(excludedSources)),
    protectedKeysPresent,
    estimatedTokens: estimateTokens(renderedText),
    maxTokens: recipe.maxTokens,
    compactedCount,
    renderedText
  };
}
