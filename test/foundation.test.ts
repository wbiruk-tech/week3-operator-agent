import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeSummary } from '../src/index';

const ROOT = path.resolve(__dirname, '../..');

test('foundation: runtime summary defaults safely to mock sandbox mode', () => {
  const prevMode = process.env.OPERATOR_MODE;
  const prevKey = process.env.OPENROUTER_API_KEY;
  try {
    delete process.env.OPERATOR_MODE;
    delete process.env.OPENROUTER_API_KEY;
    const summary = getRuntimeSummary();
    assert.equal(summary.project, 'northstar-operator-agent');
    assert.equal(summary.mode, 'mock');
    assert.equal(summary.openRouterConfigured, false);
    assert.equal(summary.sandboxOnly, true);
  } finally {
    if (prevMode === undefined) delete process.env.OPERATOR_MODE;
    else process.env.OPERATOR_MODE = prevMode;
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevKey;
  }
});

test('foundation: Node built-in node:sqlite works in memory', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE ping (id INTEGER PRIMARY KEY, msg TEXT NOT NULL)');
  db.prepare('INSERT INTO ping (msg) VALUES (?)').run('ok');
  const row = db.prepare('SELECT msg FROM ping WHERE id = 1').get() as { msg: string };
  assert.equal(row.msg, 'ok');
  db.close();
});

test('foundation: required project directories exist', () => {
  const requiredDirs = [
    'config/policies',
    'registries/owners',
    'registries/products',
    'registries/agents',
    'src/registries',
    'src/executor',
    'src/agents',
    'src/context',
    'src/memory',
    'src/policy',
    'src/approvals',
    'src/persistence',
    'src/events',
    'src/pipeline',
    'src/integrations',
    'src/observability',
    'src/evaluation',
    'market/prospects',
    'market/owner-script',
    'market/mail-sandbox',
    'market/scenarios',
    'memory/weekly',
    'traces',
    'evals/cases',
    'evals/results',
    'evals/provenance',
    'test',
    'docs',
    'scripts'
  ];

  for (const rel of requiredDirs) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `Missing directory: ${rel}`);
  }
});

test('foundation: .gitignore excludes .env and local databases', () => {
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\.env$/m);
  assert.match(gitignore, /^\*\.db$/m);
  assert.match(gitignore, /^node_modules\/$/m);
});
