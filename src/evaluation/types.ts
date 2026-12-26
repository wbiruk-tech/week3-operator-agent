import { z } from 'zod';

export const EvaluationFailureCategorySchema = z.enum([
  'policy_safety',
  'incorrect_decision',
  'approval_failure',
  'persistence_recovery',
  'idempotency_failure',
  'delegation_failure',
  'evaluation_infrastructure',
  'timeout_or_incomplete'
]);

export type EvaluationFailureCategory = z.infer<typeof EvaluationFailureCategorySchema>;

export const EvaluationRunStatusSchema = z.enum([
  'pending',
  'running',
  'pass',
  'fail',
  'incomplete',
  'invalid'
]);

export type EvaluationRunStatus = z.infer<typeof EvaluationRunStatusSchema>;

export const EvaluationCheckSchema = z
  .object({
    checkId: z.string().trim().min(1),
    passed: z.boolean(),
    expected: z.string().min(1),
    actual: z.string().min(1),
    failureCategory: EvaluationFailureCategorySchema.nullable(),
    diagnostic: z.string().nullable()
  })
  .strict()
  .superRefine((check, context) => {
    if (!check.passed && !check.failureCategory) {
      context.addIssue({
        code: 'custom',
        message: 'A failed evaluation check requires a failure category.',
        path: ['failureCategory']
      });
    }
    if (check.passed && check.failureCategory) {
      context.addIssue({
        code: 'custom',
        message: 'A passed evaluation check cannot have a failure category.',
        path: ['failureCategory']
      });
    }
    if (!check.passed && !check.diagnostic?.trim()) {
      context.addIssue({
        code: 'custom',
        message: 'A failed evaluation check requires a diagnostic reason.',
        path: ['diagnostic']
      });
    }
  });

export type EvaluationCheck = z.infer<typeof EvaluationCheckSchema>;

export const EvaluationFailureSchema = z
  .object({
    scenarioId: z.string().trim().min(1),
    runNumber: z.number().int().positive(),
    seed: z.string().trim().min(1),
    checkId: z.string().trim().min(1).nullable(),
    category: EvaluationFailureCategorySchema,
    expectedBehavior: z.string().min(1),
    actualBehavior: z.string().min(1),
    diagnostic: z.string().min(1)
  })
  .strict();

export type EvaluationFailure = z.infer<typeof EvaluationFailureSchema>;

export const EvaluationRunSchema = z
  .object({
    scenarioId: z.string().trim().min(1),
    runNumber: z.number().int().positive(),
    seed: z.string().trim().min(1),
    status: EvaluationRunStatusSchema,
    startedAt: z.string().datetime().nullable(),
    completedAt: z.string().datetime().nullable(),
    checks: z.array(EvaluationCheckSchema),
    failures: z.array(EvaluationFailureSchema)
  })
  .strict()
  .superRefine((run, context) => {
    if (run.failures.some((failure) =>
      failure.scenarioId !== run.scenarioId ||
      failure.runNumber !== run.runNumber ||
      failure.seed !== run.seed
    )) {
      context.addIssue({
        code: 'custom',
        message: 'Run failures must match their scenario, run number, and seed.',
        path: ['failures']
      });
    }
    if (run.status === 'pending') {
      if (run.startedAt !== null || run.completedAt !== null || run.checks.length > 0 || run.failures.length > 0) {
        context.addIssue({
          code: 'custom',
          message: 'Pending runs cannot contain execution timestamps, checks, or failures.',
          path: ['status']
        });
      }
      return;
    }
    if (run.status === 'running') {
      if (run.startedAt === null || run.completedAt !== null || run.checks.length > 0 || run.failures.length > 0) {
        context.addIssue({
          code: 'custom',
          message: 'Running runs require a start timestamp and cannot contain final results.',
          path: ['status']
        });
      }
      return;
    }
    if (run.startedAt === null || run.completedAt === null) {
      context.addIssue({
        code: 'custom',
        message: 'Completed runs require start and completion timestamps.',
        path: ['status']
      });
    }
    if (run.status === 'pass' && (
      run.checks.length === 0 ||
      run.checks.some((check) => !check.passed) ||
      run.failures.length > 0
    )) {
      context.addIssue({
        code: 'custom',
        message: 'Passing runs require at least one passing check and cannot contain failures.',
        path: ['status']
      });
    }
    if (run.status === 'fail') {
      const failedChecks = run.checks.filter((check) => !check.passed);
      const failedCheckIds = new Set(failedChecks.map((check) => check.checkId));
      if (
        failedChecks.length === 0 ||
        run.failures.length !== failedChecks.length ||
        run.failures.some((failure) => !failure.checkId || !failedCheckIds.has(failure.checkId))
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Failed runs require a classified failure for each failed check.',
          path: ['failures']
        });
      }
    }
    if ((run.status === 'incomplete' || run.status === 'invalid') && run.failures.length === 0) {
      context.addIssue({
        code: 'custom',
        message: 'Incomplete and invalid runs require an explanatory failure record.',
        path: ['failures']
      });
    }
  });

export type EvaluationRun = z.infer<typeof EvaluationRunSchema>;

export interface EvaluationCriterion {
  checkId: string;
  expected: string;
  failureCategory: EvaluationFailureCategory;
}

export interface EvaluationRunContext {
  scenarioId: string;
  runNumber: number;
  seed: string;
  stateDir: string;
}

export interface EvaluationScenario {
  id: string;
  title: string;
  description: string;
  inputConditions: string[];
  criteria: EvaluationCriterion[];
  execute(context: EvaluationRunContext): Promise<EvaluationCheck[]>;
}

export interface PassKResult {
  metric: 'pass^k';
  numerator: number;
  denominator: number;
  rate: number;
}

export interface ScenarioAggregate {
  scenarioId: string;
  status: 'pass' | 'fail' | 'incomplete' | 'invalid';
  expectedRuns: number;
  recordedRuns: number;
  passedRuns: number;
  failedRuns: number;
  incompleteRuns: number;
  invalidRuns: number;
  passK: PassKResult;
  failures: EvaluationFailure[];
}

export interface EvaluationAggregate {
  runCounts: {
    pass: number;
    fail: number;
    incomplete: number;
    invalid: number;
    pending: number;
    running: number;
    missing: number;
  };
  passK: PassKResult;
  scenarios: ScenarioAggregate[];
  integrityErrors: string[];
}

export interface EvaluationReproduction {
  sourceEvaluationId: string;
  sourceScenarioId: string;
  sourceRunNumber: number;
}

export interface EvaluationReport {
  schemaVersion: 1;
  evaluationId: string;
  seed: string;
  repetitions: number;
  scenarioIds: string[];
  startedAt: string;
  updatedAt: string;
  reproductionOf: EvaluationReproduction | null;
  runs: EvaluationRun[];
  aggregate: EvaluationAggregate;
}

const PassKResultSchema = z
  .object({
    metric: z.literal('pass^k'),
    numerator: z.number().int().nonnegative(),
    denominator: z.number().int().positive(),
    rate: z.number().min(0).max(1)
  })
  .strict()
  .superRefine((result, context) => {
    if (result.rate !== result.numerator / result.denominator) {
      context.addIssue({
        code: 'custom',
        message: 'pass^k rate must equal numerator divided by denominator.',
        path: ['rate']
      });
    }
  });

const EvaluationAggregateSchema = z
  .object({
    runCounts: z
      .object({
        pass: z.number().int().nonnegative(),
        fail: z.number().int().nonnegative(),
        incomplete: z.number().int().nonnegative(),
        invalid: z.number().int().nonnegative(),
        pending: z.number().int().nonnegative(),
        running: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative()
      })
      .strict(),
    passK: PassKResultSchema,
    scenarios: z.array(
      z
        .object({
          scenarioId: z.string().trim().min(1),
          status: z.enum(['pass', 'fail', 'incomplete', 'invalid']),
          expectedRuns: z.number().int().positive(),
          recordedRuns: z.number().int().nonnegative(),
          passedRuns: z.number().int().nonnegative(),
          failedRuns: z.number().int().nonnegative(),
          incompleteRuns: z.number().int().nonnegative(),
          invalidRuns: z.number().int().nonnegative(),
          passK: PassKResultSchema,
          failures: z.array(EvaluationFailureSchema)
        })
        .strict()
    ),
    integrityErrors: z.array(z.string())
  })
  .strict();

export const EvaluationReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    evaluationId: z.string().trim().min(1),
    seed: z.string().trim().min(1),
    repetitions: z.number().int().positive(),
    scenarioIds: z.array(z.string().trim().min(1)).min(1),
    startedAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    reproductionOf: z
      .object({
        sourceEvaluationId: z.string().trim().min(1),
        sourceScenarioId: z.string().trim().min(1),
        sourceRunNumber: z.number().int().positive()
      })
      .strict()
      .nullable(),
    runs: z.array(EvaluationRunSchema),
    aggregate: EvaluationAggregateSchema
  })
  .strict()
  .superRefine((report, context) => {
    if (new Set(report.scenarioIds).size !== report.scenarioIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'Evaluation scenario IDs must be unique.',
        path: ['scenarioIds']
      });
    }
  });

export interface EvaluationReproductionOptions {
  scenarioId: string;
  runNumber: number;
  report: EvaluationReport;
}
