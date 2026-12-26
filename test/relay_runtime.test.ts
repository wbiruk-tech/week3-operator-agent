import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RelaySession } from '../src/integrations/relay_client';
import { createRelayRuntime } from '../src/integrations/relay_runtime';

class MockSession implements RelaySession {
  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  async callTool() {
    return { content: [] };
  }
}

test('runtime keeps Relay bearer key separate from the storage encryption key', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-relay-runtime-'));
  let authorization: string | undefined;
  try {
    const runtime = createRelayRuntime({
      dataPath: path.join(directory, 'operator.db'),
      environment: {
        SIMHOURS_RELAY_URL: 'https://relay.example/mcp',
        SIMHOURS_RELAY_KEY: 'synthetic-relay-bearer',
        SIMHOURS_STORAGE_KEY: Buffer.alloc(32, 0x54).toString('base64')
      },
      handler: async () => ({ output: {} }),
      sessionFactory: (_url, headers) => {
        authorization = headers.Authorization;
        return new MockSession();
      }
    });

    assert.equal(authorization, 'Bearer synthetic-relay-bearer');
    await runtime.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('runtime does not fall back between Relay and storage keys', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-relay-runtime-'));
  const dataPath = path.join(directory, 'operator.db');
  try {
    assert.throws(
      () =>
        createRelayRuntime({
          dataPath,
          environment: {
            SIMHOURS_RELAY_URL: 'https://relay.example/mcp',
            SIMHOURS_STORAGE_KEY: Buffer.alloc(32, 0x54).toString('base64')
          },
          handler: async () => ({ output: {} }),
          sessionFactory: () => new MockSession()
        }),
      /SIMHOURS_RELAY_KEY is required/
    );
    assert.throws(
      () =>
        createRelayRuntime({
          dataPath,
          environment: {
            SIMHOURS_RELAY_URL: 'https://relay.example/mcp',
            SIMHOURS_RELAY_KEY: 'synthetic-relay-bearer'
          },
          handler: async () => ({ output: {} }),
          sessionFactory: () => new MockSession()
        }),
      /SIMHOURS_STORAGE_KEY/
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
