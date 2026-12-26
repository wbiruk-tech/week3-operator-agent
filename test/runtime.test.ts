import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

import { DurableEventQueue } from '../src/events';
import { MockModelProvider } from '../src/executor';
import { OperatorDatabase } from '../src/persistence';
import { createRuntime, LocalRuntime, runCli } from '../src/index';

const REGISTRIES_DIR = path.resolve(__dirname, '../../registries');

function captureOutput(): { stream: Writable; text: () => string } {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    }
  });
  return { stream, text: () => output };
}

function countEventStatuses(database: OperatorDatabase): Record<string, number> {
  const rows = database.db
    .prepare('SELECT status, COUNT(*) AS count FROM events GROUP BY status')
    .all() as Array<{ status: string; count: number | bigint }>;
  return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
}

function observeCloseCalls(runtime: LocalRuntime) {
  let databaseCloseCalls = 0;
  let approvalCloseCalls = 0;
  const closeDatabase = runtime.database.close.bind(runtime.database);
  const closeApprovals = runtime.approvals.close.bind(runtime.approvals);
  runtime.database.close = () => {
    databaseCloseCalls += 1;
    closeDatabase();
  };
  runtime.approvals.close = () => {
    approvalCloseCalls += 1;
    closeApprovals();
  };
  return () => ({ databaseCloseCalls, approvalCloseCalls });
}

test('runtime: queues durably, processes one event, reports status, and closes on exit', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-runtime-'));
  const databasePath = path.join(dataDir, 'operator.db');
  const killSwitchPath = path.join(dataDir, 'KILL_SWITCH');
  const killSwitchData = '{"engaged":false,"reason":"preserve existing local state"}';
  let seedDatabase: OperatorDatabase | undefined;
  let runtime: LocalRuntime | undefined;
  let inspectionDatabase: OperatorDatabase | undefined;
  try {
    fs.writeFileSync(killSwitchPath, killSwitchData, 'utf8');
    seedDatabase = new OperatorDatabase(databasePath);
    new DurableEventQueue(seedDatabase).enqueue({
      eventId: 'evt-existing-pending',
      eventType: 'manual_trigger',
      logicalId: 'existing-pending',
      payload: { prompt: 'Existing durable event' }
    });
    seedDatabase.close();
    seedDatabase = undefined;

    runtime = createRuntime({ mode: 'mock', dataDir, registriesDir: REGISTRIES_DIR });
    const getCloseCalls = observeCloseCalls(runtime);
    assert.ok(runtime.provider instanceof MockModelProvider);
    assert.equal(runtime.provider.calls, 0, 'Runtime startup must not process pending events');
    assert.equal(
      runtime.workflow.events.getById('evt-existing-pending')?.status,
      'pending',
      'Existing pending event must remain unprocessed at startup'
    );

    const output = captureOutput();
    const input = Readable.from([
      'trigger First CLI prompt\n' +
      'trigger Second CLI prompt\n' +
      'status\n' +
      'process\n' +
      'status\n' +
      'exit\n'
    ]);
    await runCli(runtime, input, output.stream);

    assert.equal(runtime.provider.calls, 1, 'One process command must make one mock call');
    assert.match(output.text(), /Operational status: .*"events":\{"pending":3,"due":3,"processing":0,"completed":0,"failed":0/);
    assert.match(output.text(), /Operational status: .*"events":\{"pending":2,"due":2,"processing":0,"completed":1,"failed":0/);
    assert.match(output.text(), /Shutting down the local runtime/);
    assert.deepEqual(getCloseCalls(), { databaseCloseCalls: 1, approvalCloseCalls: 1 });
    assert.equal(fs.readFileSync(killSwitchPath, 'utf8'), killSwitchData);

    inspectionDatabase = new OperatorDatabase(databasePath);
    const statuses = countEventStatuses(inspectionDatabase);
    assert.deepEqual(statuses, { completed: 1, pending: 2 });
    const eventRows = inspectionDatabase.db
      .prepare('SELECT payload_json FROM events')
      .all() as Array<{ payload_json: string }>;
    const prompts = eventRows.map(
      (row) => (JSON.parse(row.payload_json) as { prompt: string }).prompt
    );
    assert.ok(prompts.includes('First CLI prompt'));
    assert.ok(prompts.includes('Second CLI prompt'));
    assert.ok(prompts.includes('Existing durable event'));
  } finally {
    try {
      seedDatabase?.close();
    } finally {
      try {
        inspectionDatabase?.close();
      } finally {
        try {
          await runtime?.close();
        } finally {
          fs.rmSync(dataDir, { recursive: true, force: true });
        }
      }
    }
  }
});

test('runtime: terminal EOF shuts down and closes both database connections', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-runtime-eof-'));
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createRuntime({ mode: 'mock', dataDir, registriesDir: REGISTRIES_DIR });
    const getCloseCalls = observeCloseCalls(runtime);
    const output = captureOutput();

    await runCli(runtime, Readable.from(['help\n']), output.stream);

    assert.match(output.text(), /Commands:/);
    assert.match(output.text(), /approve <id> \[note\]/);
    assert.match(output.text(), /pause <reason>/);
    assert.match(output.text(), /usage \[all\|operational\|evaluation\|replay\]/);
    assert.deepEqual(getCloseCalls(), { databaseCloseCalls: 1, approvalCloseCalls: 1 });
    assert.ok(runtime.provider instanceof MockModelProvider);
    assert.equal(runtime.provider.calls, 0);
  } finally {
    try {
      await runtime?.close();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test('runtime: supports OpenRouter tool-calling mode without making a provider request at startup', async () => {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-runtime-openrouter-'));
  const dataDir = path.join(parentDir, 'runtime');
  let runtime: LocalRuntime | undefined;
  try {
    runtime = createRuntime({ mode: 'openrouter', dataDir, registriesDir: REGISTRIES_DIR });
    assert.equal(runtime.provider.name, 'openrouter');
    assert.equal(fs.existsSync(dataDir), true);
  } finally {
    await runtime?.close();
    fs.rmSync(parentDir, { recursive: true, force: true });
  }
});

test('runtime: rejects unknown modes before creating runtime data', () => {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-runtime-mode-'));
  const dataDir = path.join(parentDir, 'runtime');
  try {
    assert.throws(
      () => createRuntime({ mode: 'unrecognized', dataDir, registriesDir: REGISTRIES_DIR }),
      /Unsupported OPERATOR_MODE/
    );
    assert.equal(fs.existsSync(dataDir), false);
  } finally {
    fs.rmSync(parentDir, { recursive: true, force: true });
  }
});
