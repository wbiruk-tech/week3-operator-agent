import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ZodError } from 'zod';
import {
  EvaluationAggregate,
  EvaluationCheck,
  EvaluationCheckSchema,
  EvaluationFailure,
  EvaluationReport,
  EvaluationReportSchema,
  EvaluationReproduction,
  EvaluationRun,
  EvaluationRunSchema,
  EvaluationScenario
} from './types';

export interface RunEvaluationOptions {
  scenarios: EvaluationScenario[];
  repetitions: number;
  seed: string;
  stateRoot?: string;
  fixedSeed?: boolean;
  reproductionOf?: EvaluationReproduction | null;
  onUpdate?: (report: EvaluationReport) => void;
}

export function deriveEvaluationSeed(
  baseSeed: string,
  scenarioId: string,
  runNumber: number
): string {
  return crypto
    .createHash('sha256')
    .update(`${baseSeed}\0${scenarioId}\0${runNumber}`)
    .digest('hex')
    .slice(0, 24);
}

function passK(numerator: number, denominator: number): EvaluationAggregate['passK'] {
  return {
    metric: 'pass^k',
    numerator,
    denominator,
    rate: numerator / denominator
  };
}

function incompleteFailure(
  scenarioId: string,
  runNumber: number,
  seed: string,
  actualBehavior: string
): EvaluationFailure {
  return {
    scenarioId,
    runNumber,
    seed,
    checkId: null,
    category: 'timeout_or_incomplete',
    expectedBehavior: 'A completed run with a valid result for every declared scenario criterion.',
    actualBehavior,
    diagnostic: 'This repetition is not a successful result and is excluded from the pass^k numerator.'
  };
}

export function calculateEvaluationAggregate(
  input: Pick<EvaluationReport, 'scenarioIds' | 'repetitions' | 'seed' | 'reproductionOf' | 'runs'>
): EvaluationAggregate {
  const integrityErrors: string[] = [];
  const selectedIds = new Set(input.scenarioIds);
  const runsByScenario = new Map<string, EvaluationRun[]>();
  const runCounts = {
    pass: 0,
    fail: 0,
    incomplete: 0,
    invalid: 0,
    pending: 0,
    running: 0,
    missing: 0
  };

  for (const run of input.runs) {
    if (!EvaluationRunSchema.safeParse(run).success) {
      integrityErrors.push(`Invalid run record for scenario "${run.scenarioId}".`);
      runCounts.invalid += 1;
      continue;
    }
    if (!selectedIds.has(run.scenarioId)) {
      integrityErrors.push(`Unexpected result for scenario "${run.scenarioId}".`);
      runCounts.invalid += 1;
      continue;
    }
    const scenarioRuns = runsByScenario.get(run.scenarioId) ?? [];
    scenarioRuns.push(run);
    runsByScenario.set(run.scenarioId, scenarioRuns);
  }

  const scenarios = input.scenarioIds.map((scenarioId) => {
    const recorded = runsByScenario.get(scenarioId) ?? [];
    const runsByNumber = new Map<number, EvaluationRun>();
    let duplicateRun = false;
    for (const run of recorded) {
      if (run.runNumber > input.repetitions) {
        integrityErrors.push(
          `Scenario "${scenarioId}" has out-of-range run number ${run.runNumber}.`
        );
        duplicateRun = true;
        runCounts.invalid += 1;
        continue;
      }
      if (runsByNumber.has(run.runNumber)) {
        integrityErrors.push(
          `Scenario "${scenarioId}" has duplicate run number ${run.runNumber}.`
        );
        duplicateRun = true;
        runCounts.invalid += 1;
        continue;
      }
      runsByNumber.set(run.runNumber, run);
      runCounts[run.status] += 1;
    }

    const failures: EvaluationFailure[] = [];
    let passedRuns = 0;
    let failedRuns = 0;
    let incompleteRuns = 0;
    let invalidRuns = 0;
    for (let runNumber = 1; runNumber <= input.repetitions; runNumber += 1) {
      const run = runsByNumber.get(runNumber);
      if (!run) {
        runCounts.missing += 1;
        incompleteRuns += 1;
        const missingSeed = input.reproductionOf
          ? input.seed
          : deriveEvaluationSeed(input.seed, scenarioId, runNumber);
        failures.push(incompleteFailure(
          scenarioId,
          runNumber,
          missingSeed,
          'No result record exists for this expected repetition.'
        ));
        continue;
      }
      if (run.status === 'pass') {
        passedRuns += 1;
      } else if (run.status === 'fail') {
        failedRuns += 1;
        failures.push(...run.failures);
      } else if (run.status === 'invalid') {
        invalidRuns += 1;
        failures.push(...run.failures);
      } else {
        incompleteRuns += 1;
        failures.push(
          ...run.failures,
          incompleteFailure(
            scenarioId,
            run.runNumber,
            run.seed,
            `Run status is "${run.status}".`
          )
        );
      }
    }

    const status: EvaluationAggregate['scenarios'][number]['status'] = duplicateRun || invalidRuns > 0
      ? 'invalid'
      : failedRuns > 0
        ? 'fail'
        : incompleteRuns > 0
          ? 'incomplete'
          : 'pass';
    return {
      scenarioId,
      status,
      expectedRuns: input.repetitions,
      recordedRuns: recorded.length,
      passedRuns,
      failedRuns,
      incompleteRuns,
      invalidRuns,
      passK: passK(status === 'pass' ? 1 : 0, 1),
      failures
    };
  });

  const passedScenarios = scenarios.filter((scenario) => scenario.status === 'pass').length;
  return {
    runCounts,
    passK: passK(integrityErrors.length === 0 ? passedScenarios : 0, input.scenarioIds.length),
    scenarios,
    integrityErrors
  };
}

function failureFromCheck(
  scenarioId: string,
  runNumber: number,
  seed: string,
  check: EvaluationCheck
): EvaluationFailure | undefined {
  if (check.passed || !check.failureCategory) return undefined;
  return {
    scenarioId,
    runNumber,
    seed,
    checkId: check.checkId,
    category: check.failureCategory,
    expectedBehavior: check.expected,
    actualBehavior: check.actual,
    diagnostic: check.diagnostic ?? 'The declared scenario criterion failed.'
  };
}

function validateScenarioChecks(
  scenario: EvaluationScenario,
  checks: EvaluationCheck[]
): string | undefined {
  if (checks.length !== scenario.criteria.length) {
    return `Expected ${scenario.criteria.length} checks but received ${checks.length}.`;
  }
  const expectedById = new Map(scenario.criteria.map((criterion) => [criterion.checkId, criterion]));
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.checkId)) return `Duplicate check ID "${check.checkId}".`;
    seen.add(check.checkId);
    const expected = expectedById.get(check.checkId);
    if (!expected) return `Unexpected check ID "${check.checkId}".`;
    if (
      check.expected !== expected.expected ||
      (!check.passed && check.failureCategory !== expected.failureCategory)
    ) {
      return `Check "${check.checkId}" does not match its declared criterion.`;
    }
  }
  return undefined;
}

function infrastructureFailure(
  scenarioId: string,
  runNumber: number,
  seed: string,
  diagnostic: string,
  category: 'evaluation_infrastructure' | 'timeout_or_incomplete'
): EvaluationFailure {
  return {
    scenarioId,
    runNumber,
    seed,
    checkId: null,
    category,
    expectedBehavior: 'The scenario completes and returns valid results for all declared criteria.',
    actualBehavior: category === 'evaluation_infrastructure'
      ? 'Scenario execution failed before a valid result was produced.'
      : 'Scenario execution did not complete.',
    diagnostic
  };
}

function safeErrorDiagnostic(error: unknown): string {
  if (!(error instanceof Error)) return 'Scenario threw a non-Error value.';
  return `${error.name}: ${error.message}`.slice(0, 500);
}

export function createEvaluationReport(
  options: Pick<RunEvaluationOptions, 'scenarios' | 'repetitions' | 'seed' | 'fixedSeed' | 'reproductionOf'>,
  evaluationId = `eval-${crypto.randomUUID()}`
): EvaluationReport {
  if (!Number.isInteger(options.repetitions) || options.repetitions < 1) {
    throw new Error('Evaluation repetitions must be a positive integer.');
  }
  if (!options.seed.trim()) throw new Error('Evaluation seed must not be blank.');
  if (options.scenarios.length === 0) throw new Error('At least one evaluation scenario is required.');
  if (new Set(options.scenarios.map((scenario) => scenario.id)).size !== options.scenarios.length) {
    throw new Error('Evaluation scenario IDs must be unique.');
  }

  const now = new Date().toISOString();
  const scenarioIds = options.scenarios.map((scenario) => scenario.id);
  const runs: EvaluationRun[] = options.scenarios.flatMap((scenario) =>
    Array.from({ length: options.repetitions }, (_, index) => {
      const runNumber = index + 1;
      return {
        scenarioId: scenario.id,
        runNumber,
        seed: options.reproductionOf || options.fixedSeed
          ? options.seed
          : deriveEvaluationSeed(options.seed, scenario.id, runNumber),
        status: 'pending' as const,
        startedAt: null,
        completedAt: null,
        checks: [],
        failures: []
      };
    })
  );
  const report: EvaluationReport = {
    schemaVersion: 1,
    evaluationId,
    seed: options.seed,
    repetitions: options.repetitions,
    scenarioIds,
    startedAt: now,
    updatedAt: now,
    reproductionOf: options.reproductionOf ?? null,
    runs,
    aggregate: calculateEvaluationAggregate({
      scenarioIds,
      repetitions: options.repetitions,
      seed: options.seed,
      reproductionOf: options.reproductionOf ?? null,
      runs
    })
  };
  return EvaluationReportSchema.parse(report);
}

export async function runEvaluation(options: RunEvaluationOptions): Promise<EvaluationReport> {
  const scenariosById = new Map(options.scenarios.map((scenario) => [scenario.id, scenario]));
  const report = createEvaluationReport(options);
  const stateRoot = path.resolve(
    options.stateRoot ?? path.join(os.tmpdir(), 'northstar-stage2-evaluations')
  );
  fs.mkdirSync(stateRoot, { recursive: true });
  const publish = (): void => {
    report.updatedAt = new Date().toISOString();
    report.aggregate = calculateEvaluationAggregate(report);
    const validated = EvaluationReportSchema.parse(report);
    Object.assign(report, validated);
    options.onUpdate?.(report);
  };

  publish();
  for (let index = 0; index < report.runs.length; index += 1) {
    const run = report.runs[index];
    const scenario = scenariosById.get(run.scenarioId);
    if (!scenario) throw new Error(`No implementation is registered for scenario "${run.scenarioId}".`);

    const stateDir = fs.mkdtempSync(
      path.join(stateRoot, `${run.scenarioId.replace(/[^a-zA-Z0-9_-]/g, '-')}-r${run.runNumber}-`)
    );
    report.runs[index] = {
      ...run,
      status: 'running',
      startedAt: new Date().toISOString()
    };
    publish();

    try {
      const checks = scenario.execute({
        scenarioId: run.scenarioId,
        runNumber: run.runNumber,
        seed: run.seed,
        stateDir
      });
      const parsedChecks = (await checks).map((check) => EvaluationCheckSchema.parse(check));
      const invalidReason = validateScenarioChecks(scenario, parsedChecks);
      if (invalidReason) {
        const failure = infrastructureFailure(
          run.scenarioId,
          run.runNumber,
          run.seed,
          invalidReason,
          'evaluation_infrastructure'
        );
        report.runs[index] = {
          ...report.runs[index],
          status: 'invalid',
          completedAt: new Date().toISOString(),
          failures: [failure]
        };
      } else {
        const failures = parsedChecks
          .map((check) => failureFromCheck(run.scenarioId, run.runNumber, run.seed, check))
          .filter((failure): failure is EvaluationFailure => failure !== undefined);
        report.runs[index] = {
          ...report.runs[index],
          status: failures.length > 0 ? 'fail' : 'pass',
          completedAt: new Date().toISOString(),
          checks: parsedChecks,
          failures
        };
      }
    } catch (error) {
      const invalidResult = error instanceof ZodError;
      report.runs[index] = {
        ...report.runs[index],
        status: invalidResult ? 'invalid' : 'incomplete',
        completedAt: new Date().toISOString(),
        failures: [
          infrastructureFailure(
            run.scenarioId,
            run.runNumber,
            run.seed,
            safeErrorDiagnostic(error),
            'evaluation_infrastructure'
          )
        ]
      };
    }
    publish();
  }
  return report;
}

export async function reproduceFailedRun(
  source: EvaluationReport,
  scenarioId: string,
  runNumber: number,
  scenarios: EvaluationScenario[],
  stateRoot?: string,
  onUpdate?: (report: EvaluationReport) => void
): Promise<EvaluationReport> {
  const failedRun = source.runs.find(
    (run) => run.scenarioId === scenarioId && run.runNumber === runNumber
  );
  if (!failedRun || !['fail', 'incomplete', 'invalid', 'pending', 'running'].includes(failedRun.status)) {
    throw new Error(`No unsuccessful or incomplete run exists for "${scenarioId}" run ${runNumber}.`);
  }
  const scenario = scenarios.find((candidate) => candidate.id === scenarioId);
  if (!scenario) throw new Error(`No implementation is registered for scenario "${scenarioId}".`);

  return runEvaluation({
    scenarios: [scenario],
    repetitions: 1,
    seed: failedRun.seed,
    fixedSeed: true,
    stateRoot,
    reproductionOf: {
      sourceEvaluationId: source.evaluationId,
      sourceScenarioId: scenarioId,
      sourceRunNumber: runNumber
    },
    onUpdate
  });
}

export function writeEvaluationReport(
  reportPath: string,
  report: EvaluationReport,
  overwrite = false
): void {
  if (!overwrite && fs.existsSync(reportPath)) {
    throw new Error(`Evaluation output already exists: ${reportPath}`);
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

export function readEvaluationReport(reportPath: string): EvaluationReport {
  const raw: unknown = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const report = EvaluationReportSchema.parse(raw);
  const calculated = calculateEvaluationAggregate(report);
  if (!isDeepStrictEqual(calculated, report.aggregate)) {
    throw new Error('Evaluation aggregate does not match its individual run records.');
  }
  return report;
}
