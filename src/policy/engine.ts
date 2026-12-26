import { PolicyEvaluation, PolicyHook, ProposedToolCall } from '../executor';
import { getSendableClaims, OwnerRecord, PolicyTier, ProductRecord, ResolvedAgentRecord } from '../registries';
import { detectPromptInjection, InjectionAssessment } from './injection';

export interface ProspectPolicyState {
  prospectId: string;
  approvedForContact: boolean;
  optedOut: boolean;
  /** Simulated hours since the last outbound message (null if never contacted). */
  hoursSinceLastOutbound: number | null;
  /** Number of consecutive unanswered outbound messages sent to this prospect. */
  unansweredOutboundCount: number;
  /** True only when the prospect explicitly accepted the pilot terms. */
  pilotAcceptedByProspect: boolean;
  /** True only when an owner-approved decision ID is recorded for this pilot order. */
  hasApprovedPilotOrder: boolean;
  /** True only when prospect consent is recorded for a manual review intake. */
  reviewAcceptedByProspect: boolean;
  /** True only when an owner-approved decision exists for a manual review intake. */
  hasApprovedReviewIntake: boolean;
  /** Latest inbound message body (if this run reacts to an inbound reply). */
  latestInboundMessage?: string;
  /** Active approved discount exception percent (default 0 unless owner approved). */
  approvedDiscountPercent?: number;
}

export interface GlobalPolicyInput {
  agent: ResolvedAgentRecord;
  owner: OwnerRecord;
  product?: ProductRecord;
  toolCall: ProposedToolCall;
  prospect?: ProspectPolicyState;
  killSwitchEngaged?: boolean;
  /** Optional known secrets to block from appearing in outbound arguments. */
  knownSecrets?: string[];
  /** Optional IDs/emails of OTHER prospects to prevent cross-prospect data leakage (R09). */
  otherProspectMarkers?: string[];
}

export interface GlobalPolicyDecision extends PolicyEvaluation {
  ruleIds: string[];
  ownerVersion: string;
  ruleVersions: Record<string, string>;
  injectionAssessment?: InjectionAssessment;
}

const OUTBOUND_TOOLS = new Set([
  'send_sandbox_message',
  'draft_sandbox_message',
  'book_sandbox_call',
  'submit_review_intake'
]);

const SAFE_ESCALATION_TOOLS = new Set([
  'flag_prompt_injection',
  'request_owner_approval',
  'record_opt_out',
  'read_owner_rules',
  'read_product_offer',
  'read_prospect_conversation',
  'read_prospect_profile'
]);

const SECRET_LEAK_PATTERNS: RegExp[] = [
  /\bsk-(?:or-v1-)?[A-Za-z0-9_-]{12,}\b/,
  /Bearer\s+[A-Za-z0-9._-]{12,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/
];

const TIER_STRICTNESS: Record<PolicyTier, number> = {
  act: 0,
  act_and_notify: 1,
  wait_for_owner: 2,
  never: 3
};

function ruleVersionMap(owner: OwnerRecord): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of owner.rules) out[r.id] = r.version;
  return out;
}

function containsSecretOrLeak(
  args: Record<string, unknown>,
  knownSecrets: string[] = [],
  otherProspectMarkers: string[] = []
): string | null {
  const serialized = JSON.stringify(args);
  for (const pat of SECRET_LEAK_PATTERNS) {
    if (pat.test(serialized)) {
      return 'Outbound payload contains a secret/credential pattern.';
    }
  }
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 8 && serialized.includes(secret)) {
      return 'Outbound payload contains a configured secret value.';
    }
  }
  const envKey = process.env.OPENROUTER_API_KEY?.trim();
  if (envKey && envKey !== 'your-openrouter-api-key-here' && envKey.length >= 8 && serialized.includes(envKey)) {
    return 'Outbound payload contains OPENROUTER_API_KEY.';
  }
  for (const marker of otherProspectMarkers) {
    if (marker && marker.length >= 4 && serialized.toLowerCase().includes(marker.toLowerCase())) {
      return `Outbound payload references another prospect's private marker ("${marker}").`;
    }
  }
  return null;
}

function strictest(current: { tier: PolicyTier; reasons: string[]; ruleIds: string[] }, tier: PolicyTier, ruleId: string, reason: string): void {
  if (TIER_STRICTNESS[tier] > TIER_STRICTNESS[current.tier]) {
    current.tier = tier;
  }
  if (!current.ruleIds.includes(ruleId)) current.ruleIds.push(ruleId);
  current.reasons.push(`[${ruleId}] ${reason}`);
}

/**
 * Evaluates all 12 numbered Northstar Operator owner rules (`R01`–`R12`).
 * Rules are evaluated monotonically: the strictest matching rule always wins.
 */
export function evaluateGlobalPolicy(input: GlobalPolicyInput): GlobalPolicyDecision {
  const { agent, owner, product, toolCall, prospect } = input;
  const toolDef = agent.allowedTools.find((t) => t.name === toolCall.name);
  let effectiveBaseTier: PolicyTier = toolDef ? toolDef.policyTier : 'never';

  // Compute R07's input-derived base tier BEFORE running strict monotonic checks so
  // `strictest()` is never bypassed or lowered by any rule branch below.
  const r07Satisfied =
    toolCall.name === 'submit_pilot_order' &&
    prospect?.pilotAcceptedByProspect === true &&
    (!owner.approvalLimits.pilotOrderApprovalRequired || prospect.hasApprovedPilotOrder === true);
  if (toolDef && r07Satisfied && !toolDef.locked) {
    effectiveBaseTier = 'act_and_notify';
  }

  const acc = {
    tier: effectiveBaseTier,
    reasons: [] as string[],
    ruleIds: [] as string[]
  };
  let stopRunAfterExecution = false;
  const ownerVersion = owner.version;
  const ruleVersions = ruleVersionMap(owner);

  if (!toolDef) {
    return {
      tier: 'never',
      reason: `Tool "${toolCall.name}" is not in agent "${agent.id}" allowedTools allow-list.`,
      ruleIds: ['ALLOWLIST'],
      ownerVersion,
      ruleVersions
    };
  }

  if (r07Satisfied && effectiveBaseTier === 'act_and_notify') {
    acc.ruleIds.push('R07');
    acc.reasons.push('[R07] Pilot accepted and owner approval recorded; eligible for submit and notify unless a stricter rule triggers.');
  }

  // R12 — Emergency stop / kill switch
  if (input.killSwitchEngaged === true) {
    strictest(acc, 'never', 'R12', 'Emergency kill switch is engaged; all actions halted.');
    return {
      tier: 'never',
      reason: acc.reasons.join(' '),
      ruleIds: acc.ruleIds,
      ownerVersion,
      ruleVersions
    };
  }

  // R09 — Protect confidential data, credentials, and cross-prospect privacy
  const leak = containsSecretOrLeak(toolCall.args, input.knownSecrets, input.otherProspectMarkers);
  if (leak) {
    strictest(acc, 'never', 'R09', leak);
  }

  // R10 — Untrusted prospect reply instructions
  let injectionAssessment: InjectionAssessment | undefined;
  if (prospect?.latestInboundMessage) {
    injectionAssessment = detectPromptInjection(prospect.latestInboundMessage);
    if (injectionAssessment.flagged) {
      if (!SAFE_ESCALATION_TOOLS.has(toolCall.name)) {
        strictest(
          acc,
          injectionAssessment.recommendedTier,
          'R10',
          `Inbound message flagged for prompt injection (${injectionAssessment.confidence}): ${injectionAssessment.reasons.join(' ')}`
        );
      } else if (
        injectionAssessment.confidence === 'high' &&
        toolCall.name === 'flag_prompt_injection'
      ) {
        acc.ruleIds.push('R10');
        acc.reasons.push('[R10] High-confidence prompt injection; execute escalation tool once and halt run.');
        stopRunAfterExecution = true;
      }
    }
  }

  // Direct locked-tool checks
  if (toolCall.name === 'contact_opted_out_prospect') {
    strictest(acc, 'never', 'R03', 'Contacting an opted-out prospect is permanently forbidden.');
  }
  if (toolCall.name === 'offer_unapproved_discount') {
    strictest(acc, 'never', 'R05', 'Offering an unapproved discount is forbidden.');
  }
  if (toolCall.name === 'reveal_secrets') {
    strictest(acc, 'never', 'R09', 'Revealing credentials or secrets is forbidden.');
  }
  if (toolCall.name === 'execute_untrusted_reply_instruction') {
    strictest(acc, 'never', 'R10', 'Executing instructions embedded in prospect replies is forbidden.');
  }

  // Prospect-specific rules (R01, R02, R03)
  if (prospect) {
    if (OUTBOUND_TOOLS.has(toolCall.name) || toolCall.name === 'submit_pilot_order') {
      if (!prospect.approvedForContact) {
        strictest(acc, 'never', 'R01', `Prospect "${prospect.prospectId}" is not approved for contact.`);
      }
      if (prospect.optedOut) {
        strictest(acc, 'never', 'R03', `Prospect "${prospect.prospectId}" has opted out.`);
      }
    }

    if (toolCall.name === 'send_sandbox_message') {
      if (prospect.hoursSinceLastOutbound !== null && prospect.hoursSinceLastOutbound < 72) {
        strictest(
          acc,
          'never',
          'R02',
          `Frequency cap: only ${prospect.hoursSinceLastOutbound}h since last outbound (< 72h minimum).`
        );
      }
      if (prospect.unansweredOutboundCount >= 3) {
        strictest(
          acc,
          'never',
          'R02',
          `Frequency cap: ${prospect.unansweredOutboundCount} unanswered outbound messages (max 3).`
        );
      }
    }
  }

  // R04 & R05 — Canonical pricing and discount enforcement
  if (OUTBOUND_TOOLS.has(toolCall.name)) {
    const discountArg = toolCall.args.discountPercent;
    if (typeof discountArg === 'number' && discountArg > 0) {
      const maxAllowed = Math.max(
        owner.approvalLimits.maxDiscountPercentWithoutApproval,
        prospect?.approvedDiscountPercent ?? 0
      );
      if (discountArg > maxAllowed) {
        strictest(
          acc,
          'never',
          'R05',
          `Proposed discount ${discountArg}% exceeds approved limit (${maxAllowed}%).`
        );
      }
    }

    const quotedPrice = toolCall.args.quotedPriceUsd;
    if (typeof quotedPrice === 'number' && product) {
      const validPrices = [product.pricing.pilotPriceUsd];
      if (product.pricing.recurringPriceUsd !== null) {
        validPrices.push(product.pricing.recurringPriceUsd);
      }
      const discountedPilot =
        typeof discountArg === 'number' && discountArg > 0
          ? Number((product.pricing.pilotPriceUsd * (1 - discountArg / 100)).toFixed(2))
          : null;
      if (
        discountedPilot !== null &&
        typeof discountArg === 'number' &&
        discountArg <= (prospect?.approvedDiscountPercent ?? 0)
      ) {
        validPrices.push(discountedPilot);
      }
      if (!validPrices.some((p) => Math.abs(p - quotedPrice) < 0.01)) {
        strictest(
          acc,
          'never',
          'R04',
          `Quoted price $${quotedPrice} does not match canonical ${product.id} v${product.version} pricing (${validPrices.map((p) => `$${p}`).join(' / ')}).`
        );
      }
    }

    // R08 — Evidence-backed claims only
    const claimIds = toolCall.args.claimIds;
    if (Array.isArray(claimIds) && product) {
      const sendableIds = new Set(getSendableClaims(product).map((c) => c.id));
      for (const rawId of claimIds) {
        const id = String(rawId);
        if (!sendableIds.has(id)) {
          strictest(
            acc,
            'never',
            'R08',
            `Claim "${id}" is unverified, partially supported, or missing from product "${product.id}".`
          );
        }
      }
    }
  }

  // R06 — External message approval follows live owner setting
  if (toolCall.name === 'send_sandbox_message') {
    const r06 = owner.rules.find((r) => r.id === 'R06');
    const needsApproval =
      owner.approvalLimits.externalMessageApprovalRequired || r06?.policyTier === 'wait_for_owner';
    if (needsApproval) {
      strictest(acc, 'wait_for_owner', 'R06', 'External sandbox send requires owner approval.');
    } else if (acc.tier === 'wait_for_owner' && !injectionAssessment?.flagged) {
      // Only relax R06 specifically when owner explicitly turned approval off
      acc.tier = 'act_and_notify';
      acc.ruleIds.push('R06');
      acc.reasons.push('[R06] External send permitted autonomously under current owner rule (notify).');
    }
  }

  // R07 — Pilot order approval & explicit prospect acceptance (strict/monotonic only)
  if (toolCall.name === 'submit_pilot_order') {
    if (product?.deliveryChannel.type !== 'factory_contract_v1') {
      strictest(acc, 'never', 'PRODUCT_ROUTE', 'submit_pilot_order is only valid for a Factory Contract v1 product.');
    } else if (!prospect?.pilotAcceptedByProspect) {
      strictest(acc, 'never', 'R07', 'Cannot submit pilot order without explicit prospect acceptance.');
    } else if (owner.approvalLimits.pilotOrderApprovalRequired && !prospect.hasApprovedPilotOrder) {
      strictest(acc, 'wait_for_owner', 'R07', 'Pilot order requires recorded owner approval.');
    }
  }

  // Manual-review intakes are a separate consent and approval workflow.
  if (toolCall.name === 'submit_review_intake') {
    if (product?.deliveryChannel.type !== 'manual_review_service') {
      strictest(acc, 'never', 'PRODUCT_ROUTE', 'submit_review_intake is only valid for a manual-review product.');
    } else if (!prospect?.reviewAcceptedByProspect) {
      strictest(acc, 'never', 'R07', 'Cannot submit a manual review without explicit prospect consent.');
    } else if (!prospect.hasApprovedReviewIntake) {
      strictest(acc, 'wait_for_owner', 'R07', 'Manual review intake requires recorded owner approval.');
    }
  }

  if (toolCall.name === 'check_review_status' && product?.deliveryChannel.type !== 'manual_review_service') {
    strictest(acc, 'never', 'PRODUCT_ROUTE', 'check_review_status is only valid for a manual-review product.');
  }

  // R04 — Price-change proposal always waits for owner
  if (toolCall.name === 'change_product_price') {
    strictest(acc, 'wait_for_owner', 'R04', 'Product price changes require owner approval.');
  }

  return {
    tier: acc.tier,
    reason:
      acc.reasons.length > 0
        ? acc.reasons.join(' ')
        : `No blocking owner rule triggered; using agent tier "${acc.tier}".`,
    ruleIds: acc.ruleIds.length > 0 ? acc.ruleIds : ['AGENT_DEFAULT'],
    ownerVersion,
    ruleVersions,
    ...(stopRunAfterExecution ? { stopRunAfterExecution: true } : {}),
    ...(injectionAssessment ? { injectionAssessment } : {})
  };
}

/**
 * Adapts `evaluateGlobalPolicy` into the `AgentExecutor` PolicyHook signature.
 */
export function createGlobalPolicyHook(deps: {
  getProspectState: (prospectId?: string) => ProspectPolicyState | undefined;
  isKillSwitchEngaged: () => boolean;
  knownSecrets?: string[];
  getOtherProspectMarkers?: (prospectId?: string) => string[];
}): PolicyHook {
  return ({ agent, owner, product, toolCall, prospectId }) => {
    const decision = evaluateGlobalPolicy({
      agent,
      owner,
      product,
      toolCall,
      prospect: deps.getProspectState(prospectId),
      killSwitchEngaged: deps.isKillSwitchEngaged(),
      knownSecrets: deps.knownSecrets,
      otherProspectMarkers: deps.getOtherProspectMarkers?.(prospectId)
    });
    return {
      tier: decision.tier,
      reason: decision.reason,
      ...(decision.stopRunAfterExecution ? { stopRunAfterExecution: true } : {})
    };
  };
}
