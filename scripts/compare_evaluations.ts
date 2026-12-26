import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compareEvaluations, readEvaluationReport } from '../src/evaluation';

function parseArgs(args: string[]): { before?: string; after?: string; output?: string } {
  const result: { before?: string; after?: string; output?: string } = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
    if (flag === '--before') result.before = value;
    else if (flag === '--after') result.after = value;
    else if (flag === '--output') result.output = value;
    else throw new Error(`Unknown comparison option: ${flag}`);
    index += 1;
  }
  if (!result.before || !result.after) {
    throw new Error('Usage: npm run evaluate:compare -- --before <report.json> --after <report.json> [--output <name.json>]');
  }
  return result;
}

function comparisonPath(outputName?: string): string {
  const resultsDirectory = path.resolve(process.cwd(), 'evals', 'results');
  fs.mkdirSync(resultsDirectory, { recursive: true });
  const name = outputName ??
    `comparison-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}.json`;
  const outputPath = path.resolve(resultsDirectory, name);
  const relative = path.relative(resultsDirectory, outputPath);
  if (relative.startsWith('..') || path.isAbsolute(relative) || path.extname(outputPath) !== '.json') {
    throw new Error('--output must be a .json file inside evals/results.');
  }
  if (fs.existsSync(outputPath)) throw new Error(`Comparison output already exists: ${outputPath}`);
  return outputPath;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const before = readEvaluationReport(path.resolve(options.before!));
  const after = readEvaluationReport(path.resolve(options.after!));
  const comparison = compareEvaluations(before, after);
  const outputPath = comparisonPath(options.output);
  fs.writeFileSync(outputPath, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({ output: outputPath, ...comparison }, null, 2)}\n`);
  if (!comparison.comparable || comparison.regressions.length > 0) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Evaluation comparison failed with a non-Error value.';
  console.error(`Evaluation comparison failed: ${message}`);
  process.exitCode = 1;
});
