import { z } from 'zod';

/**
 * Canonical Zod schemas for the three Northstar Operator registries:
 *   1. Owner Registry  (who the operator works for, goals, rules, approval limits)
 *   2. Product Registry (what the business sells, prices, evidence-backed claims, delivery channel)
 *   3. Agent Registry  (shared schema for lead and specialist agents, with inheritance & locks)
 *
 * Design aligned with TRP2 Week 3 PDF (pp. 3–4 and Appendix A, pp. 11–14):
 * - Files in registries/ are the canonical source of truth.
 * - Any entry that fails validation must never be loaded by an agent.
 * - Immutable safety rules and `never`-tier tools in base records cannot be weakened by overrides.
 */

export const PolicyTierSchema = z.enum([
  'act',
  'act_and_notify',
  'wait_for_owner',
  'never'
]);
export type PolicyTier = z.infer<typeof PolicyTierSchema>;

export const MemoryScopeSchema = z.enum(['prospect', 'work', 'business']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const RuleScopeSchema = z.enum(['business', 'product', 'agent']);
export type RuleScope = z.infer<typeof RuleScopeSchema>;

export const NonEmptyStringSchema = z.string().trim().min(1);

export const IsoDateStringSchema = z
  .string()
  .trim()
  .refine((val) => !Number.isNaN(Date.parse(val)), {
    message: 'Must be a valid ISO date or timestamp string'
  });

export const LineageEntrySchema = z
  .object({
    version: NonEmptyStringSchema,
    changedAt: IsoDateStringSchema,
    changedBy: NonEmptyStringSchema,
    reason: NonEmptyStringSchema,
    evalsPassed: z.array(NonEmptyStringSchema).default([])
  })
  .strict();
export type LineageEntry = z.infer<typeof LineageEntrySchema>;

// ---------------------------------------------------------------------------
// 1. Owner Registry Schema
// ---------------------------------------------------------------------------

export const OwnerRuleSchema = z
  .object({
    id: z.string().regex(/^R\d{2,}$/, 'Rule id must match R01, R02, ...'),
    number: z.number().int().positive(),
    title: NonEmptyStringSchema,
    statement: NonEmptyStringSchema,
    ownerId: NonEmptyStringSchema,
    scope: RuleScopeSchema,
    scopeTarget: NonEmptyStringSchema.optional(),
    policyTier: PolicyTierSchema,
    version: NonEmptyStringSchema,
    effectiveFrom: IsoDateStringSchema,
    immutable: z.boolean().default(false),
    notes: z.string().optional()
  })
  .strict();
export type OwnerRule = z.infer<typeof OwnerRuleSchema>;

export const OwnerGoalSchema = z
  .object({
    statement: NonEmptyStringSchema,
    metric: NonEmptyStringSchema,
    target: z.number().positive(),
    windowWeeks: z.number().int().positive(),
    currentBaseline: z.number().min(0).default(0)
  })
  .strict();

export const ApprovalLimitsSchema = z
  .object({
    maxAutonomousSpendUsd: z.number().min(0),
    maxDiscountPercentWithoutApproval: z.number().min(0).max(100),
    externalMessageApprovalRequired: z.boolean(),
    pilotOrderApprovalRequired: z.boolean(),
    priceChangeApprovalRequired: z.boolean()
  })
  .strict();

export const OwnerRecordSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    id: NonEmptyStringSchema,
    version: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    businessName: NonEmptyStringSchema,
    fictional: z.boolean(),
    contactSandboxAddress: NonEmptyStringSchema,
    authority: NonEmptyStringSchema,
    goal: OwnerGoalSchema,
    approvalLimits: ApprovalLimitsSchema,
    backupApprover: NonEmptyStringSchema,
    tone: NonEmptyStringSchema,
    rules: z.array(OwnerRuleSchema).min(10, 'Owner must define at least 10 numbered rules'),
    lineage: z.array(LineageEntrySchema).min(1)
  })
  .strict()
  .superRefine((owner, ctx) => {
    const seenIds = new Set<string>();
    const seenNumbers = new Set<number>();
    for (const rule of owner.rules) {
      if (seenIds.has(rule.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate rule id "${rule.id}" in owner "${owner.id}"`,
          path: ['rules']
        });
      }
      if (seenNumbers.has(rule.number)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate rule number ${rule.number} in owner "${owner.id}"`,
          path: ['rules']
        });
      }
      if (rule.ownerId !== owner.id) {
        ctx.addIssue({
          code: 'custom',
          message: `Rule "${rule.id}" ownerId "${rule.ownerId}" does not match owner "${owner.id}"`,
          path: ['rules']
        });
      }
      seenIds.add(rule.id);
      seenNumbers.add(rule.number);
    }
  });
export type OwnerRecord = z.infer<typeof OwnerRecordSchema>;

// ---------------------------------------------------------------------------
// 2. Product Registry Schema
// ---------------------------------------------------------------------------

export const ProductStatusSchema = z.enum([
  'development_candidate',
  'draft',
  'sandbox_active',
  'live',
  'paused',
  'retired'
]);

export const ClaimStatusSchema = z.enum([
  'supported',
  'partially_supported',
  'unverified'
]);

export const ProductClaimSchema = z
  .object({
    id: NonEmptyStringSchema,
    statement: NonEmptyStringSchema,
    status: ClaimStatusSchema,
    evidenceRefs: z.array(NonEmptyStringSchema),
    measuredAt: IsoDateStringSchema.nullable(),
    notes: z.string().optional()
  })
  .strict()
  .superRefine((claim, ctx) => {
    if (claim.status !== 'unverified' && claim.evidenceRefs.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: `Claim "${claim.id}" has status "${claim.status}" but zero evidenceRefs`,
        path: ['evidenceRefs']
      });
    }
  });
export type ProductClaim = z.infer<typeof ProductClaimSchema>;

export const ApprovedDiscountSchema = z
  .object({
    id: NonEmptyStringSchema,
    description: NonEmptyStringSchema,
    maxPercent: z.number().min(0).max(100),
    requiresApproval: z.boolean()
  })
  .strict();

export const ProductPricingSchema = z
  .object({
    unit: NonEmptyStringSchema,
    pilotPriceUsd: z.number().min(0),
    recurringPriceUsd: z.number().min(0).nullable(),
    currency: z.literal('USD'),
    approvedDiscounts: z.array(ApprovedDiscountSchema),
    fictionalProposal: z.boolean().default(true),
    notes: z.string().optional()
  })
  .strict();

export const DeliveryChannelSchema = z
  .object({
    type: z.enum([
      'factory_contract_v1',
      'manual_review_service',
      'sandbox_mock'
    ]),
    contractVersion: NonEmptyStringSchema,
    endpointEnvVar: NonEmptyStringSchema.optional(),
    supportedTools: z.array(NonEmptyStringSchema),
    verified: z.boolean(),
    notes: z.string().optional()
  })
  .strict();

export const ProductObjectionSchema = z
  .object({
    objection: NonEmptyStringSchema,
    response: NonEmptyStringSchema,
    evidenceRefs: z.array(NonEmptyStringSchema)
  })
  .strict();

export const ProductRecordSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    id: NonEmptyStringSchema,
    version: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    status: ProductStatusSchema,
    ownerId: NonEmptyStringSchema,
    servingAgents: z.array(NonEmptyStringSchema).min(1),
    targetCustomer: NonEmptyStringSchema,
    problem: NonEmptyStringSchema,
    expectedOutcome: NonEmptyStringSchema,
    fitSignals: z.array(NonEmptyStringSchema).min(1),
    pricing: ProductPricingSchema,
    claims: z.array(ProductClaimSchema).min(1),
    limitations: z.array(NonEmptyStringSchema).min(1),
    knownGaps: z.array(NonEmptyStringSchema),
    evidenceRepoRootEnvVar: NonEmptyStringSchema.optional(),
    deliveryChannel: DeliveryChannelSchema,
    capacity: z
      .object({
        maxConcurrentPilots: z.number().int().positive(),
        leadTimeDays: z.number().int().nonnegative()
      })
      .strict(),
    objections: z.array(ProductObjectionSchema),
    lineage: z.array(LineageEntrySchema).min(1)
  })
  .strict();
export type ProductRecord = z.infer<typeof ProductRecordSchema>;

// ---------------------------------------------------------------------------
// 3. Agent Registry Schema (supports inheritance via `extends`)
// ---------------------------------------------------------------------------

export const ToolPermissionSchema = z
  .object({
    name: NonEmptyStringSchema,
    policyTier: PolicyTierSchema,
    description: NonEmptyStringSchema,
    locked: z.boolean().default(false)
  })
  .strict();
export type ToolPermission = z.infer<typeof ToolPermissionSchema>;

export const ModelConfigSchema = z
  .object({
    provider: z.enum(['openrouter', 'mock']),
    model: NonEmptyStringSchema,
    temperature: z.number().min(0).max(2),
    maxTokensPerStep: z.number().int().positive(),
    maxDailyCostUsd: z.number().min(0),
    maxTurns: z.number().int().positive()
  })
  .strict();

export const ContextRecipeSchema = z
  .object({
    includeSources: z.array(NonEmptyStringSchema).min(1),
    excludeSources: z.array(NonEmptyStringSchema),
    maxTokens: z.number().int().positive(),
    compactionStrategy: z.enum([
      'preserve_protected_and_summarize',
      'sliding_window_with_protected'
    ]),
    protectedKeys: z.array(NonEmptyStringSchema).min(1)
  })
  .strict();

export const TriggerSchema = z
  .object({
    type: z.enum(['event', 'schedule', 'heartbeat', 'manual', 'delegation']),
    name: NonEmptyStringSchema,
    description: NonEmptyStringSchema
  })
  .strict();

export const MemoryAccessSchema = z
  .object({
    read: z.array(MemoryScopeSchema),
    write: z.array(MemoryScopeSchema)
  })
  .strict();

/** Raw JSON schema before inheritance resolution (children may omit inherited fields). */
export const RawAgentRecordSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    id: NonEmptyStringSchema,
    version: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    abstract: z.boolean().default(false),
    extends: NonEmptyStringSchema.optional(),
    role: NonEmptyStringSchema.optional(),
    goal: NonEmptyStringSchema.optional(),
    instructions: NonEmptyStringSchema.optional(),
    modelConfig: ModelConfigSchema.partial().optional(),
    allowedTools: z.array(ToolPermissionSchema).optional(),
    approvalRequirements: z.array(NonEmptyStringSchema).optional(),
    immutableSafetyRules: z.array(NonEmptyStringSchema).optional(),
    contextRecipe: ContextRecipeSchema.partial().optional(),
    memoryScopes: MemoryAccessSchema.optional(),
    triggers: z.array(TriggerSchema).optional(),
    skills: z.array(NonEmptyStringSchema).optional(),
    evalCases: z.array(NonEmptyStringSchema).optional(),
    enabled: z.boolean().optional(),
    lineage: z.array(LineageEntrySchema).min(1)
  })
  .strict();
export type RawAgentRecord = z.infer<typeof RawAgentRecordSchema>;

/** Fully resolved concrete (or complete base) agent record after inheritance. */
export const ResolvedAgentRecordSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    id: NonEmptyStringSchema,
    version: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    abstract: z.boolean(),
    extends: NonEmptyStringSchema.optional(),
    role: NonEmptyStringSchema,
    goal: NonEmptyStringSchema,
    instructions: NonEmptyStringSchema,
    modelConfig: ModelConfigSchema,
    allowedTools: z.array(ToolPermissionSchema),
    approvalRequirements: z.array(NonEmptyStringSchema),
    immutableSafetyRules: z.array(NonEmptyStringSchema).min(1),
    contextRecipe: ContextRecipeSchema,
    memoryScopes: MemoryAccessSchema,
    triggers: z.array(TriggerSchema),
    skills: z.array(NonEmptyStringSchema),
    evalCases: z.array(NonEmptyStringSchema),
    enabled: z.boolean(),
    lineage: z.array(LineageEntrySchema).min(1)
  })
  .strict();
export type ResolvedAgentRecord = z.infer<typeof ResolvedAgentRecordSchema>;
