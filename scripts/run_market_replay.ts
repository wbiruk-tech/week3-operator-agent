import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src';
import { InMemoryTraceSink } from '../src/observability';
import {
  createMarketReplayRunId,
  loadMarketInputs,
  MarketReplayEngine,
  MarketReplayProvider
} from '../src/market';

function readSeed(args: string[], defaultSeed: string): string {
  if (args.length === 0) return defaultSeed;
  if (args.length !== 2 || args[0] !== '--seed' || !args[1].trim()) {
    throw new Error('Usage: npm run market:replay [-- --seed <reproducible-seed>]');
  }
  return args[1].trim();
}

async function main(): Promise<void> {
  const { market, ownerScript } = loadMarketInputs();
  const seed = readSeed(process.argv.slice(2), market.seed);
  const runId = createMarketReplayRunId(market.id, seed);
  const dataDir = path.join(os.tmpdir(), 'northstar-market-replay', runId);
  const traceSink = new InMemoryTraceSink();
  const runtime = createRuntime({
    mode: 'mock',
    dataDir,
    provider: new MarketReplayProvider(),
    traceSink
  });
  try {
    const replay = new MarketReplayEngine({
      market,
      ownerScript,
      seed,
      workflow: runtime.workflow,
      database: runtime.database,
      approvals: runtime.approvals,
      bundle: runtime.bundle,
      traceSink
    });
    const result = await replay.runUntil(28);
    const outputPath = path.resolve(process.cwd(), 'market', 'results', 'stage1-replay.jsonl');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, replay.toJsonLines(), 'utf8');
    process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
    process.stdout.write(`Safe replay log: ${outputPath}\n`);
  } finally {
    await runtime.close();
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Market replay failed: ${message}`);
  process.exitCode = 1;
});
