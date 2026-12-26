import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluationScenarios,
  readEvaluationReport,
  reproduceFailedRun,
  runEvaluation,
  writeEvaluationReport
} from '../src/evaluation';

interface CliOptions {
  repetitions: number;
  seed: string;
  scenarios: string[];
  outputName?: string;
  reproduceFrom?: string;
  reproduceScenario?: string;
  reproduceRun?: number;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    repetitions: 3,
    seed: 'northstar-stage2-v1',
    scenarios: []
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
    if (flag === '--k') {
      options.repetitions = Number(value);
      index += 1;
    } else if (flag === '--seed') {
      options.seed = value;
      index += 1;
    } else if (flag === '--scenario') {
      options.scenarios.push(...value.split(',').map((scenarioId) => scenarioId.trim()).filter(Boolean));
      index += 1;
    } else if (flag === '--output') {
      options.outputName = value;
      index += 1;
    } else if (flag === '--reproduce-from') {
      options.reproduceFrom = value;
      index += 1;
    } else if (flag === '--run') {
      options.reproduceRun = Number(value);
      index += 1;
    } else {
      throw new Error(`Unknown evaluation option: ${flag}`);
    }
  }
  if (!Number.isInteger(options.repetitions) || options.repetitions < 1) {
    throw new Error('--k must be a positive integer.');
  }
  if (!options.seed.trim()) throw new Error('--seed must not be blank.');
  if (new Set(options.scenarios).size !== options.scenarios.length) {
    throw new Error('Scenario IDs must not be selected more than once.');
  }
  if (options.reproduceFrom) {
    if (options.scenarios.length !== 1) {
      throw new Error('--reproduce-from requires exactly one --scenario.');
    }
    options.reproduceScenario = options.scenarios[0];
    if (!Number.isInteger(options.reproduceRun) || (options.reproduceRun ?? 0) < 1) {
      throw new Error('--reproduce-from requires a positive --run number.');
    }
  }
  if (!options.reproduceFrom && (options.reproduceScenario || options.reproduceRun)) {
    throw new Error('--scenario with --run is only valid with --reproduce-from.');
  }
  return options;
}

function resultsPath(outputName?: string): string {
  const resultsDirectory = path.resolve(process.cwd(), 'evals', 'results');
  fs.mkdirSync(resultsDirectory, { recursive: true });
  const name = outputName ??
    `evaluation-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}.json`;
  const outputPath = path.resolve(resultsDirectory, name);
  const relative = path.relative(resultsDirectory, outputPath);
  if (relative.startsWith('..') || path.isAbsolute(relative) || path.extname(outputPath) !== '.json') {
    throw new Error('--output must be a .json file inside evals/results.');
  }
  return outputPath;
}

function publishToFile(outputPath: string): (report: Parameters<typeof writeEvaluationReport>[1]) => void {
  let firstWrite = true;
  return (report) => {
    writeEvaluationReport(outputPath, report, !firstWrite);
    firstWrite = false;
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const outputPath = resultsPath(options.outputName);
  const onUpdate = publishToFile(outputPath);
  const scenarios = options.scenarios.length > 0
    ? evaluationScenarios.filter((scenario) => options.scenarios.includes(scenario.id))
    : evaluationScenarios;
  if (options.scenarios.length > 0 && scenarios.length !== options.scenarios.length) {
    const found = new Set(scenarios.map((scenario) => scenario.id));
    const unknown = options.scenarios.filter((scenarioId) => !found.has(scenarioId));
    throw new Error(`Unknown scenario ID(s): ${unknown.join(', ')}`);
  }

  const report = options.reproduceFrom
    ? await reproduceFailedRun(
        readEvaluationReport(path.resolve(options.reproduceFrom)),
        options.reproduceScenario!,
        options.reproduceRun!,
        evaluationScenarios,
        undefined,
        onUpdate
      )
    : await runEvaluation({
        scenarios,
        repetitions: options.repetitions,
        seed: options.seed,
        onUpdate
      });
  process.stdout.write(`${JSON.stringify({
    evaluationId: report.evaluationId,
    output: outputPath,
    repetitions: report.repetitions,
    scenarioIds: report.scenarioIds,
    passK: report.aggregate.passK,
    runCounts: report.aggregate.runCounts,
    scenarios: report.aggregate.scenarios.map((scenario) => ({
      scenarioId: scenario.scenarioId,
      status: scenario.status,
      passK: scenario.passK
    }))
  }, null, 2)}\n`);
  if (report.aggregate.passK.numerator !== report.aggregate.passK.denominator) {
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Evaluation command failed with a non-Error value.';
  console.error(`Evaluation failed: ${message}`);
  process.exitCode = 1;
});
