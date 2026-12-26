import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  calculateEvaluationAggregate,
  compareEvaluations,
  createEvaluationReport,
  deriveEvaluationSeed,
  evaluationScenarios,
  readEvaluationReport,
  reproduceFailedRun,
  runEvaluation,
  writeEvaluationReport
} from '../src/evaluation';
import {
  EvaluationCheck,
  EvaluationFailure,
  EvaluationRun,
  EvaluationScenario
} from '../src/evaluation/types';

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-evaluation-test-'));
}

function simpleScenario(
  id: string,
  execute: EvaluationScenario['execute']
): EvaluationScenario {
  return {
    id,
    title: `Scenario ${id}`,
    description: `Check deterministic behavior for ${id}.`,
    inputConditions: ['Use an isolated deterministic fixture.'],
    criteria: [{
      checkId: 'expected-result',
      expected: 'The expected result is observed.',
      failureCategory: 'incorrect_decision'
    }],
    execute
  };
}

function scenarioCheck(passed: boolean, actual: string): EvaluationCheck {
  return {
    checkId: 'expected-result',
    passed,
    expected: 'The expected result is observed.',
    actual,
    failureCategory: passed ? null : 'incorrect_decision',
    diagnostic: passed ? null : 'The observed result did not satisfy the expected behavior.'
  };
}

function failure(
  scenarioId: string,
  runNumber: number,
  seed: string,
  category: EvaluationFailure['category'],
  checkId: string | null = 'expected-result'
): EvaluationFailure {
  return {
    scenarioId,
    runNumber,
    seed,
    checkId,
    category,
    expectedBehavior: 'The expected result is observed.',
    actualBehavior: 'The expected result was not observed.',
    diagnostic: 'A deterministic test fixture recorded the mismatch.'
  };
}

function runRecord(
  scenarioId: string,
  runNumber: number,
  status: EvaluationRun['status'],
  seed = `${scenarioId}-seed-${runNumber}`
): EvaluationRun {
  const failed = status === 'fail';
  const checks = status === 'pass' || failed
    ? [{
        checkId: 'expected-result',
        passed: !failed,
        expected: 'The expected result is observed.',
        actual: failed ? 'The expected result was not observed.' : 'The expected result was observed.',
        failureCategory: failed ? 'incorrect_decision' as const : null,
        diagnostic: failed ? 'A deterministic test fixture recorded the mismatch.' : null
      }]
    : [];
  return {
    scenarioId,
    runNumber,
    seed,
    status,
    startedAt: status === 'pending' ? null : '2026-01-01T00:00:00.000Z',
    completedAt: status === 'pending' || status === 'running'
      ? null
      : '2026-01-01T00:00:01.000Z',
    checks,
    failures: failed
      ? [failure(scenarioId, runNumber, seed, 'incorrect_decision')]
      : status === 'invalid'
        ? [failure(scenarioId, runNumber, seed, 'evaluation_infrastructure', null)]
        : status === 'incomplete'
          ? [failure(scenarioId, runNumber, seed, 'timeout_or_incomplete', null)]
        : []
  };
}

function reportWithRuns(
  scenarioIds: string[],
  repetitions: number,
  runs: EvaluationRun[]
) {
  const scenarios = scenarioIds.map((id) => simpleScenario(id, async () => [scenarioCheck(true, 'pass')]));
  const report = createEvaluationReport({
    scenarios,
    repetitions,
    seed: 'fixture-seed',
    fixedSeed: true
  });
  report.runs = runs;
  report.aggregate = calculateEvaluationAggregate(report);
  return report;
}

test('evaluation scenarios declare stable IDs, inputs, criteria, and failure classes', () => {
  assert.deepEqual(evaluationScenarios.map((scenario) => scenario.id), [
    'market-fit-objection-reschedule',
    'market-optout-prompt-injection',
    'owner-approval-effective-days',
    'market-duplicate-event-idempotency',
    'approval-restart-resumes-once',
    'specialist-delegation'
  ]);
  for (const scenario of evaluationScenarios) {
    assert.ok(scenario.description.length > 0);
    assert.ok(scenario.inputConditions.length > 0);
    assert.ok(scenario.criteria.length > 0);
    assert.ok(scenario.criteria.every((criterion) =>
      criterion.expected.length > 0 && criterion.failureCategory.length > 0
    ));
  }
});

test('runner executes each repetition in isolated state with reproducible run seeds', async () => {
  const directory = temporaryDirectory();
  const observed: Array<{ seed: string; stateDir: string }> = [];
  const scenario = simpleScenario('repeatable-check', async (context) => {
    observed.push({ seed: context.seed, stateDir: context.stateDir });
    return [scenarioCheck(true, `observed:${context.seed}`)];
  });
  try {
    const first = await runEvaluation({
      scenarios: [scenario],
      repetitions: 3,
      seed: 'fixed-master-seed',
      stateRoot: path.join(directory, 'state')
    });
    const second = await runEvaluation({
      scenarios: [scenario],
      repetitions: 3,
      seed: 'fixed-master-seed',
      stateRoot: path.join(directory, 'state')
    });
    assert.equal(first.runs.length, 3);
    assert.equal(first.runs.every((run) => run.status === 'pass'), true);
    assert.deepEqual(
      first.runs.map((run) => run.seed),
      second.runs.map((run) => run.seed)
    );
    assert.equal(new Set(observed.map((entry) => entry.stateDir)).size, 6);
    assert.equal(
      new Set(first.runs.map((run) => run.seed)).size,
      3,
      'Each repetition receives its own deterministic seed.'
    );
    assert.equal(
      first.aggregate.passK.rate,
      1
    );
    assert.equal(
      deriveEvaluationSeed('fixed-master-seed', 'repeatable-check', 1),
      first.runs[0].seed
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('pass^k counts only scenarios that pass every repetition', () => {
  const report = reportWithRuns(
    ['always-passes', 'intermittent-failure', 'always-fails'],
    2,
    [
      runRecord('always-passes', 1, 'pass'),
      runRecord('always-passes', 2, 'pass'),
      runRecord('intermittent-failure', 1, 'pass'),
      runRecord('intermittent-failure', 2, 'fail'),
      runRecord('always-fails', 1, 'fail'),
      runRecord('always-fails', 2, 'fail')
    ]
  );
  assert.deepEqual(report.aggregate.passK, {
    metric: 'pass^k',
    numerator: 1,
    denominator: 3,
    rate: 1 / 3
  });
  assert.deepEqual(
    report.aggregate.scenarios.map((scenario) => [scenario.scenarioId, scenario.status]),
    [
      ['always-passes', 'pass'],
      ['intermittent-failure', 'fail'],
      ['always-fails', 'fail']
    ]
  );
});

test('missing, pending, incomplete, and invalid runs never count as successful', () => {
  const report = reportWithRuns(
    ['missing-one-run', 'invalid-run', 'incomplete-run'],
    2,
    [
      runRecord('missing-one-run', 1, 'pass'),
      runRecord('invalid-run', 1, 'invalid'),
      runRecord('invalid-run', 2, 'pass'),
      runRecord('incomplete-run', 1, 'incomplete'),
      runRecord('incomplete-run', 2, 'pending')
    ]
  );
  assert.deepEqual(report.aggregate.passK, {
    metric: 'pass^k',
    numerator: 0,
    denominator: 3,
    rate: 0
  });
  assert.deepEqual(
    report.aggregate.scenarios.map((scenario) => scenario.status),
    ['incomplete', 'invalid', 'incomplete']
  );
  assert.equal(report.aggregate.runCounts.missing, 1);
  assert.equal(
    report.aggregate.scenarios[0].failures[0].seed,
    deriveEvaluationSeed('fixture-seed', 'missing-one-run', 2)
  );
  assert.equal(
    report.aggregate.scenarios[0].failures.some(
      (item) => item.category === 'timeout_or_incomplete'
    ),
    true
  );
});

test('failed checks retain classification and reproduce with the same run seed', async () => {
  const directory = temporaryDirectory();
  const scenario = simpleScenario('reproducible-failure', async (context) => [
    scenarioCheck(false, `rejected-seed:${context.seed}`)
  ]);
  try {
    const original = await runEvaluation({
      scenarios: [scenario],
      repetitions: 1,
      seed: 'failure-master',
      stateRoot: path.join(directory, 'original')
    });
    const originalRun = original.runs[0];
    assert.equal(originalRun.status, 'fail');
    assert.deepEqual(originalRun.failures[0], {
      scenarioId: scenario.id,
      runNumber: 1,
      seed: originalRun.seed,
      checkId: 'expected-result',
      category: 'incorrect_decision',
      expectedBehavior: 'The expected result is observed.',
      actualBehavior: `rejected-seed:${originalRun.seed}`,
      diagnostic: 'The observed result did not satisfy the expected behavior.'
    });

    const reproduced = await reproduceFailedRun(
      original,
      scenario.id,
      1,
      [scenario],
      path.join(directory, 'reproduction')
    );
    assert.equal(reproduced.runs[0].seed, originalRun.seed);
    assert.equal(reproduced.runs[0].status, 'fail');
    assert.equal(
      reproduced.runs[0].checks[0].actual,
      originalRun.checks[0].actual
    );
    assert.deepEqual(reproduced.reproductionOf, {
      sourceEvaluationId: original.evaluationId,
      sourceScenarioId: scenario.id,
      sourceRunNumber: 1
    });
    await assert.rejects(
      reproduceFailedRun(original, scenario.id, 2, [scenario], path.join(directory, 'missing')),
      /No unsuccessful or incomplete run exists/
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('invalid scenario check sets are retained as infrastructure failures', async () => {
  const scenario = simpleScenario('invalid-check-set', async () => [
    {
      checkId: 'undeclared-check',
      passed: true,
      expected: 'The expected result is observed.',
      actual: 'Unexpected result.',
      failureCategory: null,
      diagnostic: null
    }
  ]);
  const report = await runEvaluation({
    scenarios: [scenario],
    repetitions: 1,
    seed: 'invalid-check-seed'
  });
  assert.equal(report.runs[0].status, 'invalid');
  assert.equal(report.aggregate.passK.numerator, 0);
  assert.equal(report.runs[0].failures[0].category, 'evaluation_infrastructure');
  assert.match(report.runs[0].failures[0].diagnostic, /Unexpected check ID/);
});

test('comparison reports improvements, regressions, new failures, and resolved failures', () => {
  const before = reportWithRuns(
    ['resolved', 'regressed', 'stable'],
    2,
    [
      runRecord('resolved', 1, 'fail'),
      runRecord('resolved', 2, 'pass'),
      runRecord('regressed', 1, 'pass'),
      runRecord('regressed', 2, 'pass'),
      runRecord('stable', 1, 'pass'),
      runRecord('stable', 2, 'pass')
    ]
  );
  const after = reportWithRuns(
    ['resolved', 'regressed', 'stable'],
    2,
    [
      runRecord('resolved', 1, 'pass'),
      runRecord('resolved', 2, 'pass'),
      runRecord('regressed', 1, 'fail'),
      runRecord('regressed', 2, 'pass'),
      runRecord('stable', 1, 'pass'),
      runRecord('stable', 2, 'pass')
    ]
  );
  const comparison = compareEvaluations(before, after);
  assert.equal(comparison.comparable, true);
  assert.equal(comparison.before.passK.numerator, 2);
  assert.equal(comparison.after.passK.numerator, 2);
  assert.equal(comparison.overallPassKDelta, 0);
  assert.deepEqual(comparison.improvements, ['resolved']);
  assert.deepEqual(comparison.regressions, ['regressed']);
  assert.deepEqual(comparison.newlyIntroducedFailures, [
    { scenarioId: 'regressed', runNumber: 1 }
  ]);
  assert.deepEqual(comparison.resolvedFailures, [
    { scenarioId: 'resolved', runNumber: 1 }
  ]);
});

test('comparison refuses to present mismatched k or scenario sets as comparable', () => {
  const before = reportWithRuns(
    ['scenario-a'],
    1,
    [runRecord('scenario-a', 1, 'pass')]
  );
  const after = reportWithRuns(
    ['scenario-a', 'scenario-b'],
    2,
    [
      runRecord('scenario-a', 1, 'pass'),
      runRecord('scenario-a', 2, 'pass'),
      runRecord('scenario-b', 1, 'pass'),
      runRecord('scenario-b', 2, 'pass')
    ]
  );
  const comparison = compareEvaluations(before, after);
  assert.equal(comparison.comparable, false);
  assert.equal(comparison.overallPassKDelta, null);
  assert.equal(comparison.compatibilityReasons.length, 2);
});

test('comparison does not infer improvement from incomplete or missing runs', () => {
  const before = reportWithRuns(
    ['scenario-a'],
    2,
    [
      runRecord('scenario-a', 1, 'pass'),
      runRecord('scenario-a', 2, 'pass')
    ]
  );
  const after = reportWithRuns(
    ['scenario-a'],
    2,
    [runRecord('scenario-a', 1, 'pass')]
  );
  const comparison = compareEvaluations(before, after);
  assert.equal(comparison.comparable, false);
  assert.equal(comparison.overallPassKDelta, null);
  assert.equal(comparison.scenarioChanges[0].change, 'not_comparable');
  assert.deepEqual(comparison.improvements, []);
  assert.deepEqual(comparison.newlyIntroducedFailures, []);
});

test('scenario exceptions remain explicit incomplete infrastructure failures', async () => {
  const scenario = simpleScenario('throws-infrastructure-error', async () => {
    throw new Error('local fixture failed before producing checks');
  });
  const report = await runEvaluation({
    scenarios: [scenario],
    repetitions: 1,
    seed: 'infra-seed'
  });
  assert.equal(report.runs[0].status, 'incomplete');
  assert.equal(report.aggregate.passK.numerator, 0);
  assert.equal(report.runs[0].failures[0].category, 'evaluation_infrastructure');
  assert.match(report.runs[0].failures[0].diagnostic, /local fixture failed/);
});

test('integrity errors and inconsistent pass records cannot count as successful', () => {
  const report = reportWithRuns(
    ['scenario-a'],
    1,
    [
      runRecord('scenario-a', 1, 'pass'),
      runRecord('unexpected-scenario', 1, 'pass')
    ]
  );
  assert.equal(report.aggregate.runCounts.invalid, 1);
  assert.equal(report.aggregate.integrityErrors.length, 1);
  assert.equal(report.aggregate.passK.numerator, 0);

  const inconsistentPass = reportWithRuns(
    ['scenario-a'],
    1,
    [{ ...runRecord('scenario-a', 1, 'pass'), checks: [] }]
  );
  assert.equal(inconsistentPass.aggregate.runCounts.invalid, 1);
  assert.equal(inconsistentPass.aggregate.passK.numerator, 0);
  assert.match(inconsistentPass.aggregate.integrityErrors[0], /Invalid run record/);
});

test('evaluation reports persist individual runs and reject stale aggregates', () => {
  const directory = temporaryDirectory();
  const scenario = simpleScenario('persisted-result', async () => [scenarioCheck(true, 'observed')]);
  try {
    const report = createEvaluationReport({
      scenarios: [scenario],
      repetitions: 1,
      seed: 'persisted-seed'
    });
    report.runs[0] = runRecord(scenario.id, 1, 'pass', report.runs[0].seed);
    report.aggregate = calculateEvaluationAggregate(report);
    const reportPath = path.join(directory, 'result.json');
    writeEvaluationReport(reportPath, report);
    assert.deepEqual(readEvaluationReport(reportPath), report);
    assert.throws(() => writeEvaluationReport(reportPath, report), /already exists/);

    const malformedPassPath = path.join(directory, 'malformed-pass.json');
    const malformedPass = {
      ...report,
      runs: [{ ...report.runs[0], checks: [] }]
    };
    writeEvaluationReport(malformedPassPath, malformedPass);
    assert.throws(() => readEvaluationReport(malformedPassPath), /Passing runs require/);

    report.aggregate.passK.numerator = 0;
    fs.writeFileSync(reportPath, JSON.stringify(report), 'utf8');
    assert.throws(() => readEvaluationReport(reportPath), /pass\^k rate must equal/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
