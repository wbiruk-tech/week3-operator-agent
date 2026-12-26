import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeSummary } from '../src/index';

const ROOT = path.resolve(__dirname, '../..');
const RELAY_ENV_KEYS = [
  'SIMHOURS_RELAY_URL',
  'SIMHOURS_RELAY_KEY',
  'SIMHOURS_STORAGE_KEY'
] as const;

type RelayEnvironment = Partial<Record<(typeof RELAY_ENV_KEYS)[number], string>>;

function withRelayEnvironment(values: RelayEnvironment, run: () => void): void {
  const previous = new Map(
    RELAY_ENV_KEYS.map((key) => [key, process.env[key]] as const)
  );
  try {
    for (const key of RELAY_ENV_KEYS) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const key of RELAY_ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('foundation: runtime summary defaults safely to mock sandbox mode', () => {
  const prevMode = process.env.OPERATOR_MODE;
  const prevKey = process.env.OPENROUTER_API_KEY;
  const prevRelayUrl = process.env.SIMHOURS_RELAY_URL;
  const prevRelayKey = process.env.SIMHOURS_RELAY_KEY;
  const prevStorageKey = process.env.SIMHOURS_STORAGE_KEY;
  try {
    delete process.env.OPERATOR_MODE;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.SIMHOURS_RELAY_URL;
    delete process.env.SIMHOURS_RELAY_KEY;
    delete process.env.SIMHOURS_STORAGE_KEY;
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
    if (prevRelayUrl === undefined) delete process.env.SIMHOURS_RELAY_URL;
    else process.env.SIMHOURS_RELAY_URL = prevRelayUrl;
    if (prevRelayKey === undefined) delete process.env.SIMHOURS_RELAY_KEY;
    else process.env.SIMHOURS_RELAY_KEY = prevRelayKey;
    if (prevStorageKey === undefined) delete process.env.SIMHOURS_STORAGE_KEY;
    else process.env.SIMHOURS_STORAGE_KEY = prevStorageKey;
  }
});

test('foundation: runtime summary recognizes complete Relay configuration', () => {
  withRelayEnvironment(
    {
      SIMHOURS_RELAY_URL: 'https://relay-config-url-canary.example/mcp',
      SIMHOURS_RELAY_KEY: 'relay-config-key-canary',
      SIMHOURS_STORAGE_KEY: Buffer.alloc(32, 0x54).toString('base64')
    },
    () => assert.equal(getRuntimeSummary().sandboxOnly, false)
  );
});

test('foundation: partial Relay configuration reports missing settings without values', () => {
  const relayUrl = 'https://relay-url-secret-canary.example/mcp';
  const relayKey = 'relay-key-secret-canary';
  const storageKey = 'storage-key-secret-canary';

  withRelayEnvironment({ SIMHOURS_RELAY_URL: relayUrl }, () => {
    assert.throws(
      () => getRuntimeSummary(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /SIMHOURS_RELAY_KEY/);
        assert.match(error.message, /SIMHOURS_STORAGE_KEY/);
        assert.equal(error.message.includes(relayUrl), false);
        return true;
      }
    );
  });

  withRelayEnvironment(
    {
      SIMHOURS_RELAY_URL: relayUrl,
      SIMHOURS_RELAY_KEY: relayKey
    },
    () => {
      assert.throws(
        () => getRuntimeSummary(),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /SIMHOURS_STORAGE_KEY/);
          for (const secret of [relayUrl, relayKey, storageKey]) {
            assert.equal(error.message.includes(secret), false);
          }
          return true;
        }
      );
    }
  );
});

test('foundation: partial Relay configuration fails before guarded startup Relay initialization', () => {
  const relayUrl = 'https://startup-relay-url-canary.example/mcp';
  const indexSource = fs.readFileSync(path.join(ROOT, 'src', 'index.ts'), 'utf8');
  const mainOffset = indexSource.indexOf('async function main(): Promise<void>');
  assert.notEqual(mainOffset, -1, 'Expected the application startup function.');
  const mainSource = indexSource.slice(mainOffset);

  withRelayEnvironment({ SIMHOURS_RELAY_URL: relayUrl }, () => {
    assert.throws(
      () => getRuntimeSummary(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /SIMHOURS_RELAY_KEY/);
        assert.match(error.message, /SIMHOURS_STORAGE_KEY/);
        assert.equal(error.message.includes(relayUrl), false);
        return true;
      }
    );
  });

  assert.match(
    mainSource,
    /if\s*\(\s*relayConfigurationPresent\(\)\s*\)\s*\{\s*relayRuntime\s*=\s*createRelayRuntime\(/
  );
  assert.equal((mainSource.match(/createRelayRuntime\s*\(/g) ?? []).length, 1);
});

test('foundation: blank Relay settings are treated as absent', () => {
  withRelayEnvironment(
    {
      SIMHOURS_RELAY_URL: ' \t ',
      SIMHOURS_RELAY_KEY: '',
      SIMHOURS_STORAGE_KEY: '  '
    },
    () => assert.equal(getRuntimeSummary().sandboxOnly, true)
  );

  withRelayEnvironment(
    {
      SIMHOURS_RELAY_URL: 'https://relay-config-url-canary.example/mcp',
      SIMHOURS_RELAY_KEY: ' \t ',
      SIMHOURS_STORAGE_KEY: 'storage-key-canary'
    },
    () => {
      assert.throws(
        () => getRuntimeSummary(),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /SIMHOURS_RELAY_KEY/);
          return true;
        }
      );
    }
  );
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
