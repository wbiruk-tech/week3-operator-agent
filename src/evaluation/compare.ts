import { calculateEvaluationAggregate } from './runner';
import { EvaluationReport } from './types';

export interface EvaluationScenarioChange {
  scenarioId: string;
  beforeStatus: string;
  afterStatus: string;
  beforePassRate: number | null;
  afterPassRate: number | null;
  delta: number | null;
  change: 'improved' | 'regressed' | 'unchanged' | 'new' | 'removed' | 'not_comparable';
}

export interface EvaluationComparison {
  schemaVersion: 1;
  beforeEvaluationId: string;
  afterEvaluationId: string;
  comparable: boolean;
  compatibilityReasons: string[];
  before: {
    scenarioCount: number;
    repetitions: number;
    runCounts: EvaluationReport['aggregate']['runCounts'];
    passK: EvaluationReport['aggregate']['passK'];
  };
  after: {
    scenarioCount: number;
    repetitions: number;
    runCounts: EvaluationReport['aggregate']['runCounts'];
    passK: EvaluationReport['aggregate']['passK'];
  };
  overallPassKDelta: number | null;
  scenarioChanges: EvaluationScenarioChange[];
  improvements: string[];
  regressions: string[];
  newlyIntroducedFailures: Array<{ scenarioId: string; runNumber: number }>;
  resolvedFailures: Array<{ scenarioId: string; runNumber: number }>;
}

export function compareEvaluations(
  before: EvaluationReport,
  after: EvaluationReport
): EvaluationComparison {
  const beforeAggregate = calculateEvaluationAggregate(before);
  const afterAggregate = calculateEvaluationAggregate(after);
  const beforeIds = [...before.scenarioIds].sort();
  const afterIds = [...after.scenarioIds].sort();
  const sameScenarios =
    beforeIds.length === afterIds.length &&
    beforeIds.every((scenarioId, index) => scenarioId === afterIds[index]);
  const compatibilityReasons: string[] = [];
  if (before.repetitions !== after.repetitions) {
    compatibilityReasons.push('Repetition counts differ; overall pass^k values are not directly comparable.');
  }
  if (!sameScenarios) {
    compatibilityReasons.push('Scenario sets differ; overall pass^k values are not directly comparable.');
  }
  const hasIncompleteOrInvalidRuns = (aggregate: ReturnType<typeof calculateEvaluationAggregate>): boolean =>
    aggregate.integrityErrors.length > 0 ||
    aggregate.runCounts.incomplete > 0 ||
    aggregate.runCounts.invalid > 0 ||
    aggregate.runCounts.pending > 0 ||
    aggregate.runCounts.running > 0 ||
    aggregate.runCounts.missing > 0;
  if (hasIncompleteOrInvalidRuns(beforeAggregate) || hasIncompleteOrInvalidRuns(afterAggregate)) {
    compatibilityReasons.push('Incomplete or invalid results prevent an overall improvement claim.');
  }
  const comparable = compatibilityReasons.length === 0;
  const beforeById = new Map(beforeAggregate.scenarios.map((scenario) => [scenario.scenarioId, scenario]));
  const afterById = new Map(afterAggregate.scenarios.map((scenario) => [scenario.scenarioId, scenario]));
  const allIds = [...new Set([...beforeIds, ...afterIds])].sort();
  const beforeIntegrityValid = beforeAggregate.integrityErrors.length === 0;
  const afterIntegrityValid = afterAggregate.integrityErrors.length === 0;

  const scenarioChanges = allIds.map((scenarioId): EvaluationScenarioChange => {
    const beforeScenario = beforeById.get(scenarioId);
    const afterScenario = afterById.get(scenarioId);
    if (!beforeScenario || !afterScenario) {
      return {
        scenarioId,
        beforeStatus: beforeScenario?.status ?? 'not_present',
        afterStatus: afterScenario?.status ?? 'not_present',
        beforePassRate: beforeScenario
          ? beforeScenario.passedRuns / beforeScenario.expectedRuns
          : null,
        afterPassRate: afterScenario
          ? afterScenario.passedRuns / afterScenario.expectedRuns
          : null,
        delta: null,
        change: beforeScenario ? 'removed' : 'new'
      };
    }
    const beforePassRate = beforeScenario.passedRuns / beforeScenario.expectedRuns;
    const afterPassRate = afterScenario.passedRuns / afterScenario.expectedRuns;
    const beforeComplete =
      beforeIntegrityValid &&
      beforeScenario.recordedRuns === beforeScenario.expectedRuns &&
      beforeScenario.incompleteRuns === 0 &&
      beforeScenario.invalidRuns === 0;
    const afterComplete =
      afterIntegrityValid &&
      afterScenario.recordedRuns === afterScenario.expectedRuns &&
      afterScenario.incompleteRuns === 0 &&
      afterScenario.invalidRuns === 0;
    if (!beforeComplete || !afterComplete) {
      return {
        scenarioId,
        beforeStatus: beforeScenario.status,
        afterStatus: afterScenario.status,
        beforePassRate,
        afterPassRate,
        delta: null,
        change: 'not_comparable'
      };
    }
    const delta = afterPassRate - beforePassRate;
    return {
      scenarioId,
      beforeStatus: beforeScenario.status,
      afterStatus: afterScenario.status,
      beforePassRate,
      afterPassRate,
      delta,
      change: delta > 0 ? 'improved' : delta < 0 ? 'regressed' : 'unchanged'
    };
  });

  const beforeRuns = new Map(
    before.runs.map((run) => [`${run.scenarioId}\0${run.runNumber}`, run])
  );
  const afterRuns = new Map(
    after.runs.map((run) => [`${run.scenarioId}\0${run.runNumber}`, run])
  );
  const newlyIntroducedFailures: EvaluationComparison['newlyIntroducedFailures'] = [];
  const resolvedFailures: EvaluationComparison['resolvedFailures'] = [];
  for (const scenarioId of comparable ? allIds : []) {
    for (let runNumber = 1; runNumber <= Math.max(before.repetitions, after.repetitions); runNumber += 1) {
      const key = `${scenarioId}\0${runNumber}`;
      const beforeRun = beforeRuns.get(key);
      const afterRun = afterRuns.get(key);
      const bothTerminal = beforeRun && afterRun &&
        ['pass', 'fail'].includes(beforeRun.status) &&
        ['pass', 'fail'].includes(afterRun.status);
      if (bothTerminal && afterRun.status === 'fail' && beforeRun.status !== 'fail') {
        newlyIntroducedFailures.push({ scenarioId, runNumber });
      }
      if (bothTerminal && beforeRun.status === 'fail' && afterRun.status === 'pass') {
        resolvedFailures.push({ scenarioId, runNumber });
      }
    }
  }

  return {
    schemaVersion: 1,
    beforeEvaluationId: before.evaluationId,
    afterEvaluationId: after.evaluationId,
    comparable,
    compatibilityReasons,
    before: {
      scenarioCount: before.scenarioIds.length,
      repetitions: before.repetitions,
      runCounts: beforeAggregate.runCounts,
      passK: beforeAggregate.passK
    },
    after: {
      scenarioCount: after.scenarioIds.length,
      repetitions: after.repetitions,
      runCounts: afterAggregate.runCounts,
      passK: afterAggregate.passK
    },
    overallPassKDelta: comparable
      ? afterAggregate.passK.rate - beforeAggregate.passK.rate
      : null,
    scenarioChanges,
    improvements: scenarioChanges
      .filter((change) => change.change === 'improved')
      .map((change) => change.scenarioId),
    regressions: scenarioChanges
      .filter((change) => change.change === 'regressed')
      .map((change) => change.scenarioId),
    newlyIntroducedFailures,
    resolvedFailures
  };
}
