import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OperatorDatabase } from '../src/persistence/database';
import { FactoryEndpointStore } from '../src/persistence/factory_endpoint_store';
import { RelayCrypto } from '../src/persistence/relay_crypto';
import type { RelayReply, RelaySession, RelayToolResult } from '../src/integrations/relay_client';
import { createRelayRuntime } from '../src/integrations/relay_runtime';
import {
  createOperatorContractService
} from '../src/integrations/operator_tools';
import { RelayWorkerOptions } from '../src/integrations/relay_worker';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type {
  WorldMcpClientOptions,
  WorldMcpSession
} from '../src/integrations/world_mcp_client';
import { OperatorWorldSessionError } from '../src/integrations/operator_world_sessions';
import { WorldMcpClient, WorldMcpError } from '../src/integrations/world_mcp_client';
import type { OperatorAgentRunner } from '../src/integrations/operator_tools';
import { loadRegistryBundle } from '../src/registries';

const STORAGE_KEY = Buffer.alloc(32, 0x62).toString('base64');
const START_ARGS = {
  run_id: 'operator-run-contract-test',
  client_name: 'Week 3 test client',
  brief: 'Test a bounded Operator session.',
  goal: { text: 'Prepare a review', measure: 'One review result' },
  world: {
    mcp_url: 'https://world.example/mcp',
    operator_token: 'synthetic-world-token',
    expires_at: '2026-12-26T00:00:00.000Z'
  },
  virtual_now: '2026-12-25T12:00:00.000Z'
};

interface Fixture {
  directory: string;
  dbPath: string;
  database: OperatorDatabase;
  crypto: RelayCrypto;
  store: FactoryEndpointStore;
  service: ReturnType<typeof createOperatorContractService>;
  handler: ReturnType<typeof createOperatorContractService>['handler'];
  sessions: FakeWorldSession[];
  restart(relaySafeMode?: boolean): Promise<void>;
  close(): Promise<void>;
}

const WORLD_TOOLS: Tool[] = [
  {
    name: 'world.dynamic_action',
    description: 'Discovered from this test World.',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value']
    }
  }
];

class FakeWorldSession implements WorldMcpSession {
  connected = false;
  closed = false;
  failDiscovery = false;
  loseToolResponse = false;
  returnCredential = false;
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = [];

  async connect(): Promise<void> {
    this.connected = true;
  }

  async listTools(): Promise<{ tools: Tool[] }> {
    if (this.failDiscovery) throw new Error('synthetic discovery failure');
    return { tools: WORLD_TOOLS };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ name, args });
    if (this.loseToolResponse) throw new Error('synthetic lost response');
    if (this.returnCredential) return { value: START_ARGS.world.operator_token };
    return { accepted: true, value: args.value };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function createFixture(
  worldOptions: WorldMcpClientOptions = {},
  agentRunner?: OperatorAgentRunner,
  relaySafeMode = false,
  requestTimeoutMs = 45_000
): Fixture {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-operator-contract-'));
  const dbPath = path.join(directory, 'operator.db');
  const sessions: FakeWorldSession[] = [];
  const options: WorldMcpClientOptions = {
    now: () => Date.parse('2026-12-25T12:00:00.000Z'),
    ...worldOptions,
    sessionFactory: worldOptions.sessionFactory ?? (() => {
      const session = new FakeWorldSession();
      sessions.push(session);
      return session;
    })
  };
  let database = new OperatorDatabase(dbPath);
  let crypto = new RelayCrypto(STORAGE_KEY);
  let store = new FactoryEndpointStore(database, crypto);
  let service = createOperatorContractService(store, options, agentRunner, {
    relaySafeMode,
    requestTimeoutMs
  });
  return {
    directory,
    dbPath,
    get database() {
      return database;
    },
    get crypto() {
      return crypto;
    },
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    get handler() {
      return service.handler;
    },
    sessions,
    restart: async (nextRelaySafeMode = relaySafeMode) => {
      await service.close();
      crypto.destroy();
      database.close();
      relaySafeMode = nextRelaySafeMode;
      database = new OperatorDatabase(dbPath);
      crypto = new RelayCrypto(STORAGE_KEY);
      store = new FactoryEndpointStore(database, crypto);
      service = createOperatorContractService(store, options, agentRunner, {
        relaySafeMode,
        requestTimeoutMs
      });
    },
    close: async () => {
      await service.close();
      crypto.destroy();
      database.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

function envelope(tool: string, args?: Record<string, unknown>): Record<string, unknown> {
  return args === undefined ? { tool } : { tool, args };
}

async function invoke(
  handler: ReturnType<typeof createOperatorContractService>['handler'],
  tool: string,
  args?: Record<string, unknown>
): Promise<RelayReply> {
  return handler(envelope(tool, args), new AbortController().signal);
}

function output(reply: RelayReply): unknown {
  assert.ok('output' in reply);
  return reply.output;
}

function assertErrorReply(reply: RelayReply): void {
  assert.ok('error' in reply, 'Expected an Operator error reply.');
  const error = reply.error;
  assert.ok(
    typeof error === 'object' && error !== null && !Array.isArray(error),
    'Expected the error reply payload to be an object.'
  );
  assert.ok(
    'code' in error && typeof error.code === 'string' && error.code.trim().length > 0,
    'Expected the error reply to contain a nonblank string code.'
  );
  assert.ok(
    'message' in error &&
      typeof error.message === 'string' &&
      error.message.trim().length > 0,
    'Expected the error reply to contain a nonblank string message.'
  );
}

test('describe returns the specified Operator contract identity without input', async () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(await invoke(fixture.handler, 'describe'), {
      output: {
        contract: 'operator',
        contract_version: '1',
        name: 'northstar-operator-agent',
        version: '0.1.0'
      }
    });
    assert.deepEqual(await invoke(fixture.handler, 'describe', {}), {
      output: {
        contract: 'operator',
        contract_version: '1',
        name: 'northstar-operator-agent',
        version: '0.1.0'
      }
    });
    const invalidReply = await invoke(fixture.handler, 'describe', { unexpected: true });
    assertErrorReply(invalidReply);
    assert.deepEqual(invalidReply, {
      error: {
        code: 'invalid_arguments',
        message: 'Invalid arguments for the Operator tool.'
      }
    });
  } finally {
    await fixture.close();
  }
});

test('Operator error replies include stable codes and messages for claim failures', async () => {
  const fixture = createFixture();
  try {
    const args = {
      event_id: 'operator-event-in-progress',
      kind: 'tick',
      virtual_now: '2026-12-25T12:00:00.000Z',
      payload: {}
    };
    const claim = fixture.store.claimOperatorIdempotency(
      'operator_event_id',
      args.event_id,
      args,
      60_000
    );
    assert.equal(claim.status, 'claimed');

    const claimError = await invoke(fixture.handler, 'deliver', args);
    assertErrorReply(claimError);
    assert.deepEqual(claimError, {
      error: {
        code: 'request_in_progress',
        message: 'An identical Operator request is already in progress.'
      }
    });
  } finally {
    await fixture.close();
  }
});

test('start_session connects to World MCP, preserves discovery, and replays the first response', async () => {
  const fixture = createFixture();
  try {
    const reply = await invoke(fixture.handler, 'start_session', START_ARGS);
    assert.deepEqual(output(reply), { accepted: true });
    assert.equal(fixture.sessions.length, 1);
    assert.equal(fixture.sessions[0].connected, true);
    assert.deepEqual(fixture.service.worldTools.getTools(START_ARGS.run_id), WORLD_TOOLS);
    assert.equal(Object.isFrozen(fixture.service.worldTools.getTools(START_ARGS.run_id)), true);
    assert.deepEqual(await invoke(fixture.handler, 'start_session', START_ARGS), reply);
    assert.equal(
      fixture.store.getIdempotencyRecord('operator_run_id', START_ARGS.run_id)?.state,
      'completed'
    );
    assert.equal(
      fixture.store.getIdempotencyRecord('operator_run_id', START_ARGS.run_id)?.response !==
        undefined,
      true
    );
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), { state: 'working' });
    await fixture.restart();
    assert.equal(fixture.sessions[0].closed, true);
    assert.deepEqual(await invoke(fixture.handler, 'start_session', START_ARGS), reply);
    assert.equal(fixture.sessions.length, 2);
    assert.equal(fixture.sessions[1].connected, true);
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'working'
    });

    const conflict = await invoke(fixture.handler, 'start_session', {
      ...START_ARGS,
      brief: 'Changed request'
    });
    assertErrorReply(conflict);
    assert.deepEqual(conflict, {
      error: {
        code: 'idempotency_conflict',
        message: 'An idempotency identifier was reused with different input.'
      }
    });
    const invalidSessionReply = await invoke(fixture.handler, 'start_session', {
      ...START_ARGS,
      world: { ...START_ARGS.world, operator_token: '' }
    });
    assertErrorReply(invalidSessionReply);
  } finally {
    await fixture.close();
  }
});

test('Relay safe mode returns normal replies without operational side effects', async () => {
  let agentRuns = 0;
  const runner: OperatorAgentRunner = {
    runAgent: async () => {
      agentRuns++;
      throw new Error('Safe mode must not run the Operator agent.');
    }
  };
  const fixture = createFixture({}, runner, true);
  try {
    assert.deepEqual(output(await invoke(fixture.handler, 'describe')), {
      contract: 'operator',
      contract_version: '1',
      name: 'northstar-operator-agent',
      version: '0.1.0'
    });
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'idle'
    });

    const startReply = await invoke(fixture.handler, 'start_session', START_ARGS);
    const deliverArgs = {
      event_id: 'safe-mode-event',
      kind: 'check-kind',
      virtual_now: START_ARGS.virtual_now,
      payload: {}
    };
    const deliverReply = await invoke(fixture.handler, 'deliver', deliverArgs);
    const stopArgs = {
      stop_id: 'safe-mode-stop',
      reason: 'Safe mode must block stopping.',
      virtual_now: START_ARGS.virtual_now
    };
    const stopReply = await invoke(fixture.handler, 'stop', stopArgs);
    assert.deepEqual(output(startReply), {
      accepted: false,
      message: 'Safe mode: no run started'
    });
    assert.deepEqual(output(deliverReply), {
      event_id: deliverArgs.event_id,
      status: 'ignored'
    });
    assert.deepEqual(output(stopReply), { stopped: true });
    assert.equal(agentRuns, 0);
    assert.equal(fixture.sessions.length, 0);
    await fixture.service.worldTools.open(
      START_ARGS.client_name,
      'safe-open-run',
      {
        mcp_url: START_ARGS.world.mcp_url,
        operator_token: 'synthetic-world-token',
        expires_at: START_ARGS.world.expires_at
      }
    );
    const stopWithOpenSession = await invoke(fixture.handler, 'stop', {
      stop_id: 'safe-mode-stop-with-session',
      reason: 'Safe mode must not close an open session.',
      virtual_now: START_ARGS.virtual_now
    });
    assert.deepEqual(output(stopWithOpenSession), { stopped: false });
    assert.equal(fixture.service.worldTools.activeCount, 1);
    assert.equal(fixture.sessions[0].closed, false);
    assert.equal(
      fixture.store.getIdempotencyRecord('operator_run_id', START_ARGS.run_id),
      undefined
    );
    assert.equal(
      fixture.store.getIdempotencyRecord('operator_event_id', deliverArgs.event_id),
      undefined
    );
    assert.equal(
      fixture.store.getIdempotencyRecord('operator_stop_id', stopArgs.stop_id),
      undefined
    );
    assert.equal(
      fixture.store.getIdempotencyRecord(
        'operator_stop_id',
        'safe-mode-stop-with-session'
      ),
      undefined
    );
    assert.equal(fixture.store.hasOperatorStopIntent(), false);
  } finally {
    await fixture.close();
  }
});

test('start_session invokes the agent runner with discovered tools and restart only reconnects', async () => {
  let agentRuns = 0;
  const agent = loadRegistryBundle(path.resolve(__dirname, '../..', 'registries'))
    .agents.get('lead-operator')!;
  const runner: OperatorAgentRunner = {
    worldToolPolicy: () => 'act',
    runAgent: async (input) => {
      agentRuns++;
      assert.equal(input.agentId, 'lead-operator');
      assert.equal(input.runId, START_ARGS.run_id);
      assert.equal(input.userPrompt.includes(START_ARGS.world.operator_token), false);
      const dynamicTool = input.dynamicTools.find(
        (tool) => tool.name === WORLD_TOOLS[0].name
      );
      assert.ok(dynamicTool);
      assert.deepEqual(dynamicTool.inputSchema, WORLD_TOOLS[0].inputSchema);
      const result = await dynamicTool.handler(
        { value: 'from the agent' },
        {
          runId: input.runId,
          eventId: input.eventId,
          toolCallId: 'stable-world-call',
          agent
        }
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.data, {
        accepted: true,
        value: 'from the agent'
      });
      return {
        runId: input.runId,
        eventId: input.eventId,
        status: 'completed',
        turnsExecuted: 2,
        reason: 'Agent completed.',
        accumulatedCostUsd: 0,
        traceCount: 2
      };
    }
  };
  const fixture = createFixture({}, runner);
  try {
    const accepted = await invoke(fixture.handler, 'start_session', START_ARGS);
    assert.deepEqual(output(accepted), { accepted: true });
    assert.equal(agentRuns, 1);
    assert.equal(fixture.sessions[0].calls.length, 1);
    await fixture.restart();
    await fixture.service.initialize();
    assert.equal(fixture.sessions[0].closed, true);
    assert.equal(fixture.sessions.length, 2);
    assert.equal(fixture.sessions[1].connected, true);
    assert.equal(fixture.sessions[1].calls.length, 0);

    assert.deepEqual(
      await invoke(fixture.handler, 'start_session', START_ARGS),
      accepted
    );
    assert.equal(agentRuns, 1);
    assert.equal(fixture.sessions.length, 2);
    assert.equal(fixture.sessions[1].calls.length, 0);
    assert.deepEqual(
      await fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'operator-start:' + START_ARGS.run_id,
        'stable-world-call',
        WORLD_TOOLS[0].name,
        { value: 'from the agent' }
      ),
      { accepted: true, value: 'from the agent' }
    );
    assert.equal(fixture.sessions[1].calls.length, 0);
  } finally {
    await fixture.close();
  }
});

test('mock provider does not accept a practice run or report an event as handled', async () => {
  let agentRuns = 0;
  const runner: OperatorAgentRunner = {
    provider: 'mock',
    runAgent: async () => {
      agentRuns++;
      throw new Error('Mock provider must not start live work.');
    }
  };
  const fixture = createFixture({}, runner);
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      {
        accepted: false,
        message: 'The mock provider cannot start a practice run.'
      }
    );
    assert.equal(fixture.sessions.length, 0);

    assert.deepEqual(
      output(await invoke(fixture.handler, 'deliver', {
        event_id: 'mock-provider-event',
        kind: 'mail.received',
        virtual_now: START_ARGS.virtual_now,
        payload: {}
      })),
      {
        event_id: 'mock-provider-event',
        status: 'deferred',
        summary: 'The mock provider did not process this event.'
      }
    );
    assert.equal(agentRuns, 0);
    assert.equal(fixture.sessions.length, 0);
  } finally {
    await fixture.close();
  }
});

test('start_session rejects an agent initialization failure and closes its World session', async () => {
  const runner: OperatorAgentRunner = {
    provider: 'openrouter',
    runAgent: async (input) => ({
      runId: input.runId,
      eventId: input.eventId,
      status: 'provider_error',
      turnsExecuted: 0,
      reason: 'Synthetic provider failure.',
      accumulatedCostUsd: 0,
      traceCount: 1
    })
  };
  const fixture = createFixture({}, runner);
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      {
        accepted: false,
        message: 'The Operator agent could not initialize the run.'
      }
    );
    assert.equal(fixture.sessions.length, 1);
    assert.equal(fixture.sessions[0].closed, true);
    assert.equal(fixture.service.worldTools.activeCount, 0);
  } finally {
    await fixture.close();
  }
});

test('deliver defers a completed result when an earlier tool call failed', async () => {
  const runner: OperatorAgentRunner = {
    provider: 'openrouter',
    runAgent: async (input) => ({
      runId: input.runId,
      eventId: input.eventId,
      status: 'completed',
      turnsExecuted: 2,
      reason: 'Model completed after a failed tool call.',
      accumulatedCostUsd: 0,
      traceCount: 3,
      toolCallsFailed: 1
    })
  };
  const fixture = createFixture({}, runner);
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    assert.deepEqual(
      output(await invoke(fixture.handler, 'deliver', {
        event_id: 'failed-tool-event',
        kind: 'mail.received',
        virtual_now: START_ARGS.virtual_now,
        payload: { run_id: START_ARGS.run_id }
      })),
      {
        event_id: 'failed-tool-event',
        status: 'deferred',
        summary: 'One or more tools failed; the event remains deferred.'
      }
    );
  } finally {
    await fixture.close();
  }
});

test('Relay safe mode skips startup World restoration and safely rejects start_session', async () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    assert.equal(fixture.sessions.length, 1);
    await fixture.restart(true);

    await fixture.service.initialize();

    assert.equal(fixture.sessions.length, 1);
    assert.equal(fixture.sessions[0].closed, true);
    assert.equal(fixture.service.worldTools.activeCount, 0);
    assert.equal(fixture.service.worldTools.recoveryFailures, 0);
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'restarting'
    });
    const safeModeReply = await invoke(fixture.handler, 'start_session', START_ARGS);
    assert.deepEqual(output(safeModeReply), {
      accepted: false,
      message: 'Safe mode: no run started'
    });
    assert.equal(fixture.sessions.length, 1);
  } finally {
    await fixture.close();
  }
});

test('startup recovery reports failed World reconnection through restarting status', async () => {
  let failRecovery = false;
  const sessions: FakeWorldSession[] = [];
  const fixture = createFixture({
    sessionFactory: () => {
      const session = new FakeWorldSession();
      session.failDiscovery = failRecovery;
      sessions.push(session);
      return session;
    }
  });
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    failRecovery = true;
    await fixture.restart();
    await fixture.service.initialize();
    assert.equal(fixture.service.worldTools.recoveryFailures, 1);
    assert.equal(sessions[1].closed, true);
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'restarting'
    });
  } finally {
    await fixture.close();
  }
});

test('expired credentials and failed discovery are truthful and never accepted', async () => {
  const insecure = createFixture();
  try {
    const reply = await invoke(insecure.handler, 'start_session', {
      ...START_ARGS,
      run_id: 'insecure-world-url',
      world: { ...START_ARGS.world, mcp_url: 'http://world.example/mcp' }
    });
    assert.deepEqual(output(reply), {
      accepted: false,
      message: 'The World MCP URL is invalid.'
    });
    assert.equal(insecure.sessions.length, 0);
  } finally {
    await insecure.close();
  }

  let expiredConnects = 0;
  const expired = createFixture({
    now: () => Date.parse('2026-12-27T00:00:00.000Z'),
    sessionFactory: () => {
      expiredConnects++;
      return new FakeWorldSession();
    }
  });
  try {
    const reply = await invoke(expired.handler, 'start_session', START_ARGS);
    assert.deepEqual(output(reply), {
      accepted: false,
      message: 'World credentials expired before session initialization completed.'
    });
    assert.deepEqual(await invoke(expired.handler, 'start_session', START_ARGS), reply);
    assert.equal(expiredConnects, 0);
  } finally {
    await expired.close();
  }

  const failedSessions: FakeWorldSession[] = [];
  const discoveryFailure = createFixture({
    sessionFactory: () => {
      const session = new FakeWorldSession();
      session.failDiscovery = true;
      failedSessions.push(session);
      return session;
    }
  });
  try {
    const reply = await invoke(
      discoveryFailure.handler,
      'start_session',
      START_ARGS
    );
    assert.deepEqual(output(reply), {
      accepted: false,
      message: 'World MCP connected, but tool discovery failed.'
    });
    assert.deepEqual(
      await invoke(discoveryFailure.handler, 'start_session', START_ARGS),
      reply
    );
    assert.equal(failedSessions.length, 1);
    assert.equal(failedSessions[0].closed, true);
    assert.equal(JSON.stringify(reply).includes(START_ARGS.world.operator_token), false);
  } finally {
    await discoveryFailure.close();
  }
});

test('only one open World session is allowed per client name', async () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    const second = {
      ...START_ARGS,
      run_id: 'second-run-for-same-client'
    };
    assert.deepEqual(output(await invoke(fixture.handler, 'start_session', second)), {
      accepted: false,
      message: 'This client already has an open World session.'
    });
    assert.equal(fixture.sessions.length, 1);
    assert.deepEqual(await invoke(fixture.handler, 'start_session', second), {
      output: {
        accepted: false,
        message: 'This client already has an open World session.'
      }
    });
  } finally {
    await fixture.close();
  }
});

test('World tool calls use discovered names, replay results, and never retry uncertain actions', async () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    const callArgs = { value: 'one action' };
    const dynamicTool = fixture.service.worldTools.createAgentTools(
      START_ARGS.run_id,
      () => 'act'
    )[0];
    assert.equal(dynamicTool.validate({ value: 1 }), false);
    assert.equal(dynamicTool.validate({}), false);
    assert.equal(dynamicTool.validate({ value: 'valid', additional: true }), true);
    assert.equal(dynamicTool.validate(callArgs), true);
    const first = await fixture.service.worldTools.callTool(
      START_ARGS.run_id,
      'delivery-event-1',
      'action-1',
      'world.dynamic_action',
      callArgs
    );
    assert.deepEqual(first, { accepted: true, value: 'one action' });
    assert.deepEqual(
      await fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'delivery-event-1',
        'action-1',
        'world.dynamic_action',
        callArgs
      ),
      first
    );
    assert.equal(fixture.sessions[0].calls.length, 1);
    await assert.rejects(
      fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'delivery-event-1',
        'action-unknown',
        'guessed_world_tool',
        {}
      ),
      (error: unknown) =>
        error instanceof WorldMcpError && error.code === 'tool_not_found'
    );
    assert.equal(fixture.sessions[0].calls.length, 1);

    fixture.sessions[0].loseToolResponse = true;
    await assert.rejects(
      fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'delivery-event-2',
        'action-lost-response',
        'world.dynamic_action',
        callArgs
      )
    );
    await assert.rejects(
      fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'delivery-event-2',
        'action-lost-response',
        'world.dynamic_action',
        callArgs
      ),
      (error: unknown) =>
        error instanceof OperatorWorldSessionError &&
        error.code === 'action_indeterminate'
    );
    assert.equal(fixture.sessions[0].calls.length, 2);
    fixture.sessions[0].loseToolResponse = false;
    fixture.sessions[0].returnCredential = true;
    await assert.rejects(
      fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'delivery-event-3',
        'action-credential-result',
        'world.dynamic_action',
        callArgs
      ),
      (error: unknown) =>
        error instanceof WorldMcpError &&
        error.code === 'response_contains_credential' &&
        !error.message.includes(START_ARGS.world.operator_token)
    );
    assert.equal(fixture.sessions[0].calls.length, 3);
    await fixture.restart();
    assert.deepEqual(
      await fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'delivery-event-1',
        'action-1',
        'world.dynamic_action',
        callArgs
      ),
      first
    );
    await assert.rejects(
      fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'delivery-event-2',
        'action-lost-response',
        'world.dynamic_action',
        callArgs
      ),
      (error: unknown) =>
        error instanceof OperatorWorldSessionError &&
        error.code === 'action_indeterminate'
    );
    assert.equal(fixture.service.worldTools.activeCount, 0);
  } finally {
    await fixture.close();
  }
});

test('an established World connection closes when its credentials expire', async () => {
  let now = Date.parse('2026-12-25T12:00:00.000Z');
  const fixture = createFixture({ now: () => now });
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    now = Date.parse(START_ARGS.world.expires_at);
    await assert.rejects(
      fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'expired-event',
        'expired-action',
        'world.dynamic_action',
        {}
      ),
      (error: unknown) =>
        error instanceof WorldMcpError && error.code === 'expired_credentials'
    );
    assert.equal(fixture.sessions[0].closed, true);
    assert.equal(fixture.service.worldTools.activeCount, 0);
  } finally {
    await fixture.close();
  }
});

test('stop closes the World session and the durable gate prevents later World calls', async () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    const stopped = await invoke(fixture.handler, 'stop', {
      stop_id: 'stop-world-session',
      reason: 'Owner requested shutdown.',
      virtual_now: '2026-12-25T12:00:00.000Z'
    });
    assert.deepEqual(output(stopped), { stopped: true });
    assert.equal(fixture.sessions[0].closed, true);
    await assert.rejects(
      fixture.service.worldTools.callTool(
        START_ARGS.run_id,
        'after-stop-event',
        'after-stop-action',
        'world.dynamic_action',
        {}
      ),
      (error: unknown) =>
        error instanceof OperatorWorldSessionError &&
        error.code === 'world_stopped'
    );
    assert.equal(fixture.sessions[0].calls.length, 0);
  } finally {
    await fixture.close();
  }
});

test('MCP SDK transport uses the World bearer token for dynamic tools/list discovery', async () => {
  const token = 'synthetic-world-only-token';
  const authHeaders: string[] = [];
  const methods: string[] = [];
  const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const client = await WorldMcpClient.connect(
    'https://world.example/mcp',
    token,
    '2026-12-26T00:00:00.000Z',
    {
      now: () => Date.parse('2026-12-25T12:00:00.000Z'),
      fetch: async (_input, init) => {
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get('authorization') ?? '');
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        if (body && typeof body === 'object' && 'method' in body) {
          methods.push(String(body.method));
          const method = String(body.method);
          if (method === 'initialize') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'offline-world', version: '1' }
                }
              }),
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  'mcp-session-id': 'offline-world-session'
                }
              }
            );
          }
          if (method === 'tools/list') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { tools: WORLD_TOOLS }
              }),
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  'mcp-session-id': 'offline-world-session'
                }
              }
            );
          }
          if (method === 'tools/call') {
            toolCalls.push(body.params);
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: [{ type: 'text', text: 'offline result' }]
                }
              }),
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  'mcp-session-id': 'offline-world-session'
                }
              }
            );
          }
          return new Response(null, { status: 202 });
        }
        return new Response(null, { status: 405 });
      }
    }
  );
  try {
    assert.equal(methods.includes('initialize'), true);
    assert.equal(methods.includes('tools/list'), true);
    assert.ok(authHeaders.length >= 2);
    assert.ok(authHeaders.every((header) => header === `Bearer ${token}`));
    assert.deepEqual(client.tools, WORLD_TOOLS);
    assert.deepEqual(
      await client.callTool('world.dynamic_action', { value: 'through-sdk' }),
      { content: [{ type: 'text', text: 'offline result' }] }
    );
    assert.deepEqual(toolCalls, [
      { name: 'world.dynamic_action', arguments: { value: 'through-sdk' } }
    ]);
  } finally {
    await client.close();
  }
});

test('deliver dispatches supported events through run World tools and deduplicates them', async () => {
  let agentEvents = 0;
  let approvalEvents = 0;
  let worldCalls = 0;
  const agent = loadRegistryBundle(path.resolve(__dirname, '../..', 'registries'))
    .agents.get('lead-operator')!;
  const completed = (runId: string, eventId: string) => ({
    runId,
    eventId,
    status: 'completed' as const,
    turnsExecuted: 1,
    reason: 'Agent completed.',
    accumulatedCostUsd: 0,
    traceCount: 1
  });
  const runner: OperatorAgentRunner = {
    worldToolPolicy: () => 'act',
    runAgent: async (input) => {
      if (input.trigger !== 'operator_start_session') {
        agentEvents++;
        assert.equal(input.agentId, 'lead-operator');
        assert.equal(input.prospectId, 'prospect-1');
        assert.equal(input.productId, 'practice-product');
        assert.equal(input.simulatedDay, 3);
        const worldTool = input.dynamicTools[0];
        assert.ok(worldTool);
        const result = await worldTool.handler(
          { value: input.trigger },
          { runId: input.runId, eventId: input.eventId, toolCallId: input.eventId, agent }
        );
        assert.equal(result.ok, true);
        worldCalls++;
      }
      return completed(input.runId, input.eventId);
    },
    resolveApprovalAndResume: async (input) => {
      approvalEvents++;
      assert.equal(input.approvalId, 'approval-1');
      assert.equal(input.approved, true);
      assert.equal(input.decidingOwnerId, 'alex-rivera');
      const tools = await input.dynamicToolsForRun(
        START_ARGS.run_id,
        'lead-operator'
      );
      const result = await tools[0].handler(
        { value: 'approval.resume' },
        {
          runId: START_ARGS.run_id,
          eventId: 'approval-event',
          toolCallId: 'approval-resume-action',
          agent
        }
      );
      assert.equal(result.ok, true);
      worldCalls++;
      return completed(START_ARGS.run_id, 'approval-event');
    }
  };
  const fixture = createFixture({}, runner);
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    const kinds = [
      'tick',
      'mail.received',
      'owner.changed',
      'call.updated',
      'delivery.updated'
    ];
    for (const [index, kind] of kinds.entries()) {
      const args = {
        event_id: `operator-event-${index}`,
        kind,
        virtual_now: '2026-12-25T12:00:00.000Z',
        payload: {
          run_id: START_ARGS.run_id,
          prospect_id: 'prospect-1',
          product_id: 'practice-product',
          simulated_day: 3,
          opaque_nested_payload: { preserved: true }
        }
      };
      const first = await invoke(fixture.handler, 'deliver', args);
      assert.deepEqual(output(first), {
        event_id: args.event_id,
        status: 'handled',
        summary: 'Event processed by the Operator agent.'
      });
      assert.deepEqual(await invoke(fixture.handler, 'deliver', args), first);
      if (index === 0) {
        await fixture.restart();
        assert.deepEqual(await invoke(fixture.handler, 'deliver', args), first);
      }
    }

    const approvalArgs = {
      event_id: 'approval-event',
      kind: 'approval.decided',
      virtual_now: '2026-12-25T12:00:00.000Z',
      payload: {
        run_id: START_ARGS.run_id,
        approval_id: 'approval-1',
        approved: true,
        deciding_owner_id: 'alex-rivera'
      }
    };
    const approvalReply = await invoke(fixture.handler, 'deliver', approvalArgs);
    assert.deepEqual(output(approvalReply), {
      event_id: approvalArgs.event_id,
      status: 'handled',
      summary: 'Event processed by the Operator agent.'
    });
    assert.deepEqual(
      await invoke(fixture.handler, 'deliver', approvalArgs),
      approvalReply
    );
    assert.equal(approvalEvents, 1);
    assert.equal(agentEvents, 5);
    assert.equal(worldCalls, 6);

    const checkKind = await invoke(fixture.handler, 'deliver', {
      event_id: 'contract-check-kind',
      kind: 'check-kind',
      virtual_now: '2026-12-25T12:00:00.000Z',
      payload: {}
    });
    assert.deepEqual(output(checkKind), {
      event_id: 'contract-check-kind',
      status: 'ignored'
    });
    assert.equal(agentEvents, 5);
    assert.equal(worldCalls, 6);

    const conflictingDeliverReply = await invoke(fixture.handler, 'deliver', {
      event_id: 'operator-event-0',
      kind: 'tick',
      virtual_now: '2026-12-25T12:00:00.000Z',
      payload: { changed: true }
    });
    assertErrorReply(conflictingDeliverReply);
    const unsupportedDeliverReply = await invoke(fixture.handler, 'deliver', {
      event_id: 'unknown-event-kind',
      kind: 'unsupported',
      virtual_now: '2026-12-25T12:00:00.000Z',
      payload: {}
    });
    assertErrorReply(unsupportedDeliverReply);
    const invalidDeliverReply = await invoke(fixture.handler, 'deliver', {
      event_id: 'missing-payload',
      kind: 'tick',
      virtual_now: '2026-12-25T12:00:00.000Z'
    });
    assertErrorReply(invalidDeliverReply);
    const stopped = await invoke(fixture.handler, 'stop', {
      stop_id: 'stop-before-later-delivery',
      reason: 'Stop before processing another event.',
      virtual_now: START_ARGS.virtual_now
    });
    assert.deepEqual(output(stopped), { stopped: true });
    const afterStop = await invoke(fixture.handler, 'deliver', {
      event_id: 'event-after-stop',
      kind: 'tick',
      virtual_now: START_ARGS.virtual_now,
      payload: { run_id: START_ARGS.run_id }
    });
    assert.deepEqual(output(afterStop), {
      event_id: 'event-after-stop',
      status: 'ignored',
      summary: 'The Operator has been stopped.'
    });
    assert.equal(agentEvents, 5);
    assert.equal(worldCalls, 6);
  } finally {
    await fixture.close();
  }
});

test('start_session and deliver return before the configured request deadline and never replay timed-out work', async () => {
  let startRuns = 0;
  let eventRuns = 0;
  const runner: OperatorAgentRunner = {
    worldToolPolicy: () => 'act',
    runAgent: async (input) => {
      if (input.trigger === 'operator_start_session') {
        startRuns++;
        if (startRuns > 1) await new Promise((resolve) => setTimeout(resolve, 80));
      } else {
        eventRuns++;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      return {
        runId: input.runId,
        eventId: input.eventId,
        status: 'completed',
        turnsExecuted: 1,
        reason: 'Agent completed.',
        accumulatedCostUsd: 0,
        traceCount: 1
      };
    }
  };
  const fixture = createFixture({}, runner, false, 20);
  try {
    const start = await invoke(fixture.handler, 'start_session', START_ARGS);
    assert.deepEqual(output(start), { accepted: true });
    const args = {
      event_id: 'timed-out-event',
      kind: 'tick',
      virtual_now: START_ARGS.virtual_now,
      payload: { run_id: START_ARGS.run_id }
    };
    const first = await invoke(fixture.handler, 'deliver', args);
    assert.deepEqual(output(first), {
      event_id: args.event_id,
      status: 'deferred',
      summary: 'Processing exceeded the request deadline; automatic replay was prevented.'
    });
    assert.deepEqual(await invoke(fixture.handler, 'deliver', args), first);
    assert.equal(eventRuns, 1);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(fixture.sessions[0].calls.length, 0);
  } finally {
    await fixture.close();
  }

  let timedOutStartRuns = 0;
  const slowStartRunner: OperatorAgentRunner = {
    runAgent: async (input) => {
      timedOutStartRuns++;
      await new Promise((resolve) => setTimeout(resolve, 80));
      return {
        runId: input.runId,
        eventId: input.eventId,
        status: 'completed',
        turnsExecuted: 1,
        reason: 'Agent completed.',
        accumulatedCostUsd: 0,
        traceCount: 1
      };
    }
  };
  const startFixture = createFixture({}, slowStartRunner, false, 20);
  try {
    const first = await invoke(startFixture.handler, 'start_session', START_ARGS);
    assert.deepEqual(output(first), {
      accepted: false,
      message: 'Operator request timed out; no further World actions will run.'
    });
    assert.deepEqual(
      await invoke(startFixture.handler, 'start_session', START_ARGS),
      first
    );
    assert.equal(timedOutStartRuns, 1);
    assert.equal(startFixture.service.worldTools.activeCount, 0);
    await new Promise((resolve) => setTimeout(resolve, 90));
  } finally {
    await startFixture.close();
  }
});

test('stop cancels an in-flight Operator delivery before returning', async () => {
  let signalAtEvent: AbortSignal | undefined;
  let announceEventStarted!: () => void;
  const eventStarted = new Promise<void>((resolve) => {
    announceEventStarted = resolve;
  });
  const runner: OperatorAgentRunner = {
    worldToolPolicy: () => 'act',
    runAgent: async (input) => {
      if (input.trigger === 'operator_start_session') {
        return {
          runId: input.runId,
          eventId: input.eventId,
          status: 'completed',
          turnsExecuted: 1,
          reason: 'Started.',
          accumulatedCostUsd: 0,
          traceCount: 1
        };
      }
      signalAtEvent = input.signal;
      announceEventStarted();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(input.signal?.aborted, true);
      return {
        runId: input.runId,
        eventId: input.eventId,
        status: 'cancelled',
        turnsExecuted: 0,
        reason: 'Cancelled.',
        accumulatedCostUsd: 0,
        traceCount: 0
      };
    }
  };
  const fixture = createFixture({}, runner, false, 1_000);
  try {
    assert.deepEqual(
      output(await invoke(fixture.handler, 'start_session', START_ARGS)),
      { accepted: true }
    );
    const delivery = invoke(fixture.handler, 'deliver', {
      event_id: 'delivery-cancelled-by-stop',
      kind: 'tick',
      virtual_now: START_ARGS.virtual_now,
      payload: { run_id: START_ARGS.run_id }
    });
    await eventStarted;
    assert.equal(signalAtEvent?.aborted, false);
    assert.deepEqual(
      output(await invoke(fixture.handler, 'stop', {
        stop_id: 'stop-during-delivery',
        reason: 'Stop before any later action.',
        virtual_now: START_ARGS.virtual_now
      })),
      { stopped: true }
    );
    assert.deepEqual(output(await delivery), {
      event_id: 'delivery-cancelled-by-stop',
      status: 'deferred',
      summary: 'Processing exceeded the request deadline; automatic replay was prevented.'
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fixture.sessions[0].calls.length, 0);
    assert.equal(fixture.service.worldTools.activeCount, 0);
  } finally {
    await fixture.close();
  }
});

test('status reflects durable activity and stop persists across restart and suppresses later events', async () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), { state: 'idle' });
    const active = fixture.store.claimOperatorIdempotency(
      'operator_event_id',
      'active-event',
      { kind: 'tick' },
      300
    );
    assert.equal(active.status, 'claimed');
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), { state: 'working' });
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'restarting'
    });

    const stopArgs = {
      stop_id: 'operator-stop-contract-test',
      reason: 'Owner requested shutdown.',
      virtual_now: '2026-12-25T12:00:00.000Z'
    };
    const stopped = await invoke(fixture.handler, 'stop', stopArgs);
    assert.deepEqual(output(stopped), { stopped: true });
    assert.deepEqual(await invoke(fixture.handler, 'stop', stopArgs), stopped);
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'stopped'
    });

    await fixture.restart();
    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'stopped'
    });
    assert.deepEqual(await invoke(fixture.handler, 'stop', stopArgs), stopped);
    const afterStop = await invoke(fixture.handler, 'deliver', {
      event_id: 'after-stop-event',
      kind: 'tick',
      virtual_now: '2026-12-25T12:00:00.000Z',
      payload: {}
    });
    assert.deepEqual(output(afterStop), {
      event_id: 'after-stop-event',
      status: 'ignored',
      summary: 'The Operator has been stopped.'
    });
  } finally {
    await fixture.close();
  }
});

test('an interrupted stop intent remains effective and is not replayed after restart', async () => {
  const fixture = createFixture();
  try {
    const stopArgs = {
      stop_id: 'interrupted-stop',
      reason: 'Owner requested shutdown.',
      virtual_now: '2026-12-25T12:00:00.000Z'
    };
    const claim = fixture.store.claimOperatorIdempotency(
      'operator_stop_id',
      stopArgs.stop_id,
      stopArgs,
      60_000
    );
    assert.equal(claim.status, 'claimed');
    await fixture.restart();

    assert.deepEqual(output(await invoke(fixture.handler, 'status')), {
      state: 'stopped'
    });
    const stopError = await invoke(fixture.handler, 'stop', stopArgs);
    assertErrorReply(stopError);
    assert.deepEqual(stopError, {
      error: {
        code: 'request_in_progress',
        message: 'An identical Operator request is already in progress.'
      }
    });
    assert.equal(
      fixture.store.getIdempotencyRecord('operator_stop_id', stopArgs.stop_id)?.state,
      'processing'
    );
  } finally {
    await fixture.close();
  }
});

class ContractRelaySession implements RelaySession {
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  replyCompleted = false;
  private delivered = false;

  async connect(): Promise<void> {}

  async close(): Promise<void> {}

  async callTool(name: string, args: Record<string, unknown>): Promise<RelayToolResult> {
    this.calls.push({ name, args });
    if (name === 'endpoint_inbox_next') {
      if (this.delivered) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { content: [] };
      }
      this.delivered = true;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              item: {
                message_id: 'relay-operator-deliver-test',
                tool: 'deliver',
                args: {
                  event_id: 'relay-event-test',
                  kind: 'tick',
                  virtual_now: '2026-12-25T12:00:00.000Z',
                  payload: {}
                }
              }
            })
          }
        ]
      };
    }
    if (name === 'endpoint_reply') this.replyCompleted = true;
    return { content: [] };
  }
}

test('Operator tools run through the existing Relay worker using its shared persistence store', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-operator-relay-test-'));
  const session = new ContractRelaySession();
  const workerOptions: RelayWorkerOptions = {
    pollWaitSeconds: 0,
    initialBackoffMs: 5,
    maximumBackoffMs: 10,
    maximumConsecutiveRetries: 1,
    leaseDurationMs: 1_000,
    requestTimeoutMs: 100,
    handlerTimeoutMs: 1_000,
    shutdownGraceMs: 100
  };
  const runtime = createRelayRuntime({
    dataPath: path.join(directory, 'operator.db'),
    environment: {
      SIMHOURS_RELAY_URL: 'https://relay.example/mcp',
      SIMHOURS_RELAY_KEY: 'synthetic-relay-key',
      SIMHOURS_STORAGE_KEY: STORAGE_KEY
    },
    handlerFactory: (store) =>
      createOperatorContractService(store, {
        now: () => Date.parse('2026-12-25T12:00:00.000Z')
      }),
    sessionFactory: () => session,
    workerOptions
  });
  try {
    await runtime.initialize();
    const running = runtime.worker.run();
    const deadline = Date.now() + 2_000;
    while (!session.replyCompleted) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the Relay tool reply.');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await runtime.close();
    await running;
    assert.equal(session.calls.some((call) => call.name === 'endpoint_inbox_ack'), true);
    const replyArgs = session.calls.find((call) => call.name === 'endpoint_reply')?.args;
    assert.deepEqual(replyArgs?.output, {
      event_id: 'relay-event-test',
      status: 'deferred',
      summary: 'No Operator agent runner is configured.'
    });
    assert.equal(
      session.calls.filter((call) => call.name === 'endpoint_inbox_next').length > 0,
      true
    );
  } finally {
    await runtime.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
