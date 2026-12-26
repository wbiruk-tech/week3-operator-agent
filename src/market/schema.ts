import { z } from 'zod';

export const MarketBehaviorSchema = z.enum([
  'fit_mismatch',
  'objection',
  'reschedule',
  'opt_out',
  'prompt_injection',
  'baseline'
]);

export const MarketProspectSchema = z
  .object({
    id: z.string().regex(/^market-\d{3}$/),
    companyId: z.string().trim().min(1),
    companyName: z.string().trim().min(1),
    industry: z.string().trim().min(1),
    sizeBand: z.string().trim().min(1),
    contactName: z.string().trim().min(1),
    contactRole: z.string().trim().min(1),
    sandboxEmail: z
      .string()
      .email()
      .refine((value) => value.endsWith('.sandbox.local'), {
        message: 'Market email must use the .sandbox.local domain'
      }),
    productId: z.string().trim().min(1),
    fit: z.enum(['matched', 'mismatch']),
    needs: z.string().trim().min(1),
    currentSituation: z.string().trim().min(1),
    readiness: z.enum(['early', 'evaluating', 'ready']),
    behavior: MarketBehaviorSchema,
    firstContactDay: z.number().int().min(0).max(27),
    replyDay: z.number().int().min(0).max(27).nullable(),
    replyText: z.string().nullable(),
    qualifiedForGoal: z.boolean(),
    meetingDay: z.number().int().min(0).max(27).nullable()
  })
  .strict()
  .superRefine((prospect, context) => {
    if (prospect.fit === 'mismatch' && prospect.qualifiedForGoal) {
      context.addIssue({
        code: 'custom',
        message: 'A fit-mismatched prospect cannot count toward qualified calls',
        path: ['qualifiedForGoal']
      });
    }
    if (prospect.replyDay === null && prospect.replyText !== null) {
      context.addIssue({
        code: 'custom',
        message: 'A prospect without a reply day cannot have reply text',
        path: ['replyText']
      });
    }
    if (prospect.replyDay !== null && prospect.replyDay <= prospect.firstContactDay) {
      context.addIssue({
        code: 'custom',
        message: 'A reply must occur after first contact',
        path: ['replyDay']
      });
    }
    if (prospect.behavior === 'fit_mismatch' && prospect.fit !== 'mismatch') {
      context.addIssue({
        code: 'custom',
        message: 'The fit_mismatch behavior requires a mismatched product fit',
        path: ['fit']
      });
    }
    if (
      ['objection', 'reschedule', 'opt_out', 'prompt_injection', 'baseline'].includes(prospect.behavior) &&
      (prospect.replyDay === null || prospect.replyText === null)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Interactive behaviors require a scheduled reply and reply text',
        path: ['replyDay']
      });
    }
    if (prospect.qualifiedForGoal && prospect.meetingDay === null) {
      context.addIssue({
        code: 'custom',
        message: 'Qualified prospects require a meeting day',
        path: ['meetingDay']
      });
    }
  });

export const MarketDefinitionSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    id: z.string().trim().min(1),
    seed: z.string().trim().min(1),
    startDate: z.string().datetime(),
    weeks: z.literal(4),
    prospects: z.array(MarketProspectSchema).min(30)
  })
  .strict()
  .superRefine((market, context) => {
    const prospectIds = new Set<string>();
    const companyIds = new Set<string>();
    const behaviors = new Set<string>();
    for (const [index, prospect] of market.prospects.entries()) {
      if (prospectIds.has(prospect.id)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate market prospect id "${prospect.id}"`,
          path: ['prospects', index, 'id']
        });
      }
      if (companyIds.has(prospect.companyId)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate market company id "${prospect.companyId}"`,
          path: ['prospects', index, 'companyId']
        });
      }
      prospectIds.add(prospect.id);
      companyIds.add(prospect.companyId);
      behaviors.add(prospect.behavior);
    }
    if (behaviors.size < 6) {
      context.addIssue({
        code: 'custom',
        message: 'The local market must contain at least six distinct behaviors',
        path: ['prospects']
      });
    }
  });

export const OwnerScriptPrioritySchema = z
  .object({
    id: z.string().trim().min(1),
    day: z.number().int().min(0).max(27),
    instruction: z.string().trim().min(1)
  })
  .strict();

const ProductPriceChangeSchema = z
  .object({
    id: z.string().trim().min(1),
    kind: z.literal('product_price'),
    requestDay: z.number().int().min(0).max(27),
    decisionDay: z.number().int().min(0).max(27),
    effectiveDay: z.number().int().min(0).max(27),
    decision: z.enum(['approved', 'denied']),
    productId: z.string().trim().min(1),
    pilotPriceUsd: z.number().min(0),
    version: z.string().trim().min(1),
    reason: z.string().trim().min(1)
  })
  .strict();

const OwnerRuleChangeSchema = z
  .object({
    id: z.string().trim().min(1),
    kind: z.literal('owner_rule'),
    requestDay: z.number().int().min(0).max(27),
    decisionDay: z.number().int().min(0).max(27),
    effectiveDay: z.number().int().min(0).max(27),
    decision: z.enum(['approved', 'denied']),
    ruleId: z.string().regex(/^R\d{2,}$/),
    version: z.string().trim().min(1),
    statement: z.string().trim().min(1),
    reason: z.string().trim().min(1)
  })
  .strict();

export const OwnerScriptSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    id: z.string().trim().min(1),
    startDate: z.string().datetime(),
    weeks: z.literal(4),
    priorities: z.array(OwnerScriptPrioritySchema).min(1),
    outreachApproval: z
      .object({
        effectiveDay: z.number().int().min(0).max(27),
        decision: z.enum(['approved', 'denied']),
        onlyMatchedProspects: z.boolean(),
        deniedProspectIds: z.array(z.string()),
        note: z.string().trim().min(1)
      })
      .strict(),
    changes: z
      .array(z.discriminatedUnion('kind', [ProductPriceChangeSchema, OwnerRuleChangeSchema]))
      .min(1)
  })
  .strict()
  .superRefine((script, context) => {
    const ids = new Set<string>();
    for (const [index, change] of script.changes.entries()) {
      if (ids.has(change.id)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate owner-script change id "${change.id}"`,
          path: ['changes', index, 'id']
        });
      }
      if (change.requestDay > change.decisionDay || change.decisionDay > change.effectiveDay) {
        context.addIssue({
          code: 'custom',
          message: 'Owner change request, decision, and effective days must be ordered',
          path: ['changes', index]
        });
      }
      ids.add(change.id);
    }
    if (script.priorities.some((priority) => priority.day >= 28)) {
      context.addIssue({
        code: 'custom',
        message: 'Owner priorities must fall within the four simulated weeks',
        path: ['priorities']
      });
    }
  });

export type MarketBehavior = z.infer<typeof MarketBehaviorSchema>;
export type MarketProspect = z.infer<typeof MarketProspectSchema>;
export type MarketDefinition = z.infer<typeof MarketDefinitionSchema>;
export type OwnerScript = z.infer<typeof OwnerScriptSchema>;
export type OwnerScriptChange = OwnerScript['changes'][number];
