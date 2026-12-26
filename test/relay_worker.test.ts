import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OperatorDatabase } from '../src/persistence/database';
import { FactoryEndpointStore } from '../src/persistence/factory_endpoint_store';
import { RelayCrypto } from '../src/persistence/relay_crypto';
import {
  RelayClientError,
  RelayInboxDiagnostics,
  RelayOperations,
  RelayReply,
  RelayRequestOptions,
  RelayToolResult
} from '../src/integrations/relay_client';
import {
  RelayWorker,
  RelayWorkerLogEvent,
  RelayWorkerOptions
} from '../src/integrations/relay_worker';

const STORAGE_KEY = Buffer.alloc(32, 0x39).toString('base64');
const MESSAGE_ID = 'relay-id-canary-8d65';
const MESSAGE_BODY = 'credential-and-body-canary-a13f';
const PENDING_REPLY_BODY_CANARY = 'pending-reply-body-canary-7c2a';
const PERSISTED_REPLY_MESSAGE_CANARY = 'persisted-reply-message-canary-5e91';

function messageResponse(item: unknown): RelayToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ item }) }] };
}

class MockRelay implements RelayOperations {
  readonly calls: string[] = [];
  readonly inbox: RelayToolResult[] = [];
  readonly ackTimes: number[] = [];
  readonly replyValues: Array<{ messageId: string; reply: RelayReply }> = [];
  reconnectCount = 0;
  ackCount = 0;
  replyCount = 0;
  pollHandler?: (options?: RelayRequestOptions) => Promise<RelayToolResult>;
  onAck?: (messageId: string, options?: RelayRequestOptions) => Promise<void> | void;
  onReply?: (
    messageId: string,
    reply: RelayReply,
    options?: RelayRequestOptions
  ) => Promise<void> | void;
  pollDelayMs = 4;

  async connect(): Promise<void> {
    this.calls.push('connect');
  }

  async disconnect(): Promise<void> {
    this.calls.push('disconnect');
  }

  async reconnect(): Promise<void> {
    this.calls.push('reconnect');
    this.reconnectCount += 1;
  }

  async endpoint_inbox_next(
    _waitSeconds?: number,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult> {
    this.calls.push('poll');
    if (this.pollHandler) return this.pollHandler(options);
    await new Promise((resolve) => setTimeout(resolve, this.pollDelayMs));
    return this.inbox.shift() ?? { content: [] };
  }

  async endpoint_inbox_ack(
    messageId: string,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult> {
    this.calls.push('ack');
    this.ackCount += 1;
    this.ackTimes.push(Date.now());
    await this.onAck?.(messageId, options);
    return { content: [] };
  }

  async endpoint_reply(
    messageId: string,
    reply: RelayReply,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult> {
    this.calls.push('reply');
    this.replyCount += 1;
    this.replyValues.push({ messageId, reply });
    await this.onReply?.(messageId, reply, options);
    return { content: [] };
  }
}

function createStore(): {
  readonly store: FactoryEndpointStore;
  dbPath: string;
  openSecondStore(): FactoryEndpointStore;
  restart(): void;
  close(): void;
} {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-relay-worker-'));
  const dbPath = path.join(directory, 'operator.db');
  let database = new OperatorDatabase(dbPath);
  let crypto = new RelayCrypto(STORAGE_KEY);
  let store = new FactoryEndpointStore(database, crypto);
  const secondary: Array<{ database: OperatorDatabase; crypto: RelayCrypto }> = [];
  const closeSecondary = (): void => {
    for (const handle of secondary.splice(0)) {
      handle.crypto.destroy();
      handle.database.close();
    }
  };
  return {
    get store() {
      return store;
    },
    dbPath,
    openSecondStore: () => {
      const secondDatabase = new OperatorDatabase(dbPath);
      const secondCrypto = new RelayCrypto(STORAGE_KEY);
      const secondStore = new FactoryEndpointStore(secondDatabase, secondCrypto);
      secondary.push({ database: secondDatabase, crypto: secondCrypto });
      return secondStore;
    },
    restart: () => {
      closeSecondary();
      crypto.destroy();
      database.close();
      database = new OperatorDatabase(dbPath);
      crypto = new RelayCrypto(STORAGE_KEY);
      store = new FactoryEndpointStore(database, crypto);
    },
    close: () => {
      closeSecondary();
      crypto.destroy();
      database.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for Relay worker test state.');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function workerOptions(overrides: Partial<RelayWorkerOptions> = {}): RelayWorkerOptions {
  return {
    pollWaitSeconds: 0,
    initialBackoffMs: 5,
    maximumBackoffMs: 8,
    maximumConsecutiveRetries: 4,
    leaseDurationMs: 120,
    requestTimeoutMs: 30,
    handlerTimeoutMs: 500,
    shutdownGraceMs: 100,
    ...overrides
  };
}

function seedMessage(
  store: FactoryEndpointStore,
  messageId: string,
  envelope: unknown,
  state: 'received' | 'reply_pending' | 'processing',
  leaseDurationMs = 10_000,
  reply: unknown = { output: { durable: true } }
): string {
  const ownerId = `test-owner-${messageId}`;
  store.recordRelayMessage(messageId, envelope);
  assert.equal(store.claimRelayMessage(messageId, ownerId, leaseDurationMs).status, 'claimed');
  if (state === 'received') return ownerId;
  store.transitionRelayMessage(messageId, ownerId, { state: 'acked' });
  if (state === 'processing') {
    store.transitionRelayMessage(messageId, ownerId, { state: 'processing' });
    return ownerId;
  }
  store.transitionRelayMessage(messageId, ownerId, { state: 'processing' });
  store.transitionRelayMessage(messageId, ownerId, {
    state: 'reply_pending',
    reply
  });
  return ownerId;
}

interface PendingReplyRecovery {
  fixture: ReturnType<typeof createStore>;
  relay: MockRelay;
  worker: RelayWorker;
  running: Promise<void>;
  messageId: string;
  logEvents: RelayWorkerLogEvent[];
}

function startPendingReplyRecovery(reply: unknown): PendingReplyRecovery {
  const fixture = createStore();
  const messageId = 'pending-reply-id-canary-2026';
  const ownerId = seedMessage(
    fixture.store,
    messageId,
    { message_id: messageId, body: PENDING_REPLY_BODY_CANARY },
    'reply_pending',
    10_000,
    reply
  );
  assert.equal(fixture.store.releaseRelayMessageLease(messageId, ownerId), true);
  fixture.restart();

  const relay = new MockRelay();
  const logEvents: RelayWorkerLogEvent[] = [];
  const worker = new RelayWorker(
    relay,
    fixture.store,
    async () => {
      throw new Error('Pending reply recovery must not rerun the handler.');
    },
    (event) => logEvents.push(event),
    workerOptions()
  );
  return { fixture, relay, worker, running: worker.run(), messageId, logEvents };
}

function assertRecoveryLogsContainNoPersistedData(
  recovery: PendingReplyRecovery
): void {
  const serializedLogs = JSON.stringify(recovery.logEvents);
  assert.equal(serializedLogs.includes(recovery.messageId), false);
  assert.equal(serializedLogs.includes(PENDING_REPLY_BODY_CANARY), false);
  assert.equal(serializedLogs.includes(PERSISTED_REPLY_MESSAGE_CANARY), false);
}

async function finishPendingReplyRecovery(
  recovery: PendingReplyRecovery
): Promise<void> {
  await waitFor(
    () => recovery.fixture.store.getRelayMessage(recovery.messageId)?.state === 'replied'
  );
  await recovery.worker.stop();
  await recovery.running;
  assertRecoveryLogsContainNoPersistedData(recovery);
}

test('worker persists before ACK, persists replies before sending, and logs no message data', async () => {
  const fixture = createStore();
  try {
    const incoming = {
      message_id: MESSAGE_ID,
      kind: 'opaque-contract-message',
      body: MESSAGE_BODY
    };
    const relay = new MockRelay();
    relay.inbox.push(messageResponse(incoming));
    relay.onAck = () => {
      const persisted = fixture.store.getRelayMessage(MESSAGE_ID);
      assert.equal(persisted?.state, 'received');
      assert.ok(persisted?.leaseOwner);
    };
    relay.onReply = () => {
      const persisted = fixture.store.getRelayMessage(MESSAGE_ID);
      assert.equal(persisted?.state, 'reply_pending');
      assert.ok(persisted?.leaseOwner);
    };
    const logEvents: RelayWorkerLogEvent[] = [];
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async (message) => {
        handled += 1;
        assert.deepEqual(message, incoming);
        return { output: { accepted: true } };
      },
      (event) => logEvents.push(event),
      workerOptions()
    );

    const running = worker.run();
    await waitFor(() => fixture.store.getRelayMessage(MESSAGE_ID)?.state === 'replied');
    await worker.stop();
    await running;

    assert.equal(handled, 1);
    assert.deepEqual(relay.calls.slice(0, 4), ['connect', 'poll', 'ack', 'reply']);
    assert.deepEqual(fixture.store.getRelayMessage(MESSAGE_ID)?.reply, {
      output: { accepted: true }
    });
    assert.equal(logEvents.includes('message_received'), true);
    assert.equal(logEvents.includes('stopped'), true);
    assert.equal(logEvents.join('|').includes(MESSAGE_ID), false);
    assert.equal(logEvents.join('|').includes(MESSAGE_BODY), false);
    const dbBytes = fs.readFileSync(fixture.dbPath);
    assert.equal(dbBytes.includes(Buffer.from(MESSAGE_ID)), false);
    assert.equal(dbBytes.includes(Buffer.from(MESSAGE_BODY)), false);
  } finally {
    fixture.close();
  }
});

test('worker recovers pending replies and expires interrupted processing without replay', async () => {
  const fixture = createStore();
  try {
    const replyPendingId = 'reply-pending-canary-33d1';
    const interruptedId = 'processing-canary-4b77';
    const replyOwner = seedMessage(
      fixture.store,
      replyPendingId,
      { message_id: replyPendingId, body: 'saved-result' },
      'reply_pending'
    );
    assert.equal(fixture.store.releaseRelayMessageLease(replyPendingId, replyOwner), true);
    seedMessage(
      fixture.store,
      interruptedId,
      { message_id: interruptedId, body: 'possibly-executed' },
      'processing',
      100
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    fixture.restart();

    const relay = new MockRelay();
    const logEvents: RelayWorkerLogEvent[] = [];
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => {
        handled += 1;
        return { output: {} };
      },
      (event) => logEvents.push(event),
      workerOptions()
    );
    const running = worker.run();
    await waitFor(
      () =>
        fixture.store.getRelayMessage(replyPendingId)?.state === 'replied' &&
        fixture.store.getRelayMessage(interruptedId)?.state === 'indeterminate'
    );
    await worker.stop();
    await running;

    assert.equal(handled, 0);
    assert.equal(relay.replyCount, 1);
    assert.equal(logEvents.includes('processing_interrupted'), true);
  } finally {
    fixture.close();
  }
});

test('worker adds a code to a recovered legacy error without rewriting its saved reply', async () => {
  const originalReply = { error: { message: PERSISTED_REPLY_MESSAGE_CANARY } };
  const recovery = startPendingReplyRecovery(originalReply);
  try {
    await finishPendingReplyRecovery(recovery);
    assert.deepEqual(recovery.relay.replyValues[0]?.reply, {
      error: { code: 'operator_error' }
    });
    assert.deepEqual(
      recovery.fixture.store.getRelayMessage(recovery.messageId)?.reply,
      originalReply
    );
  } finally {
    recovery.fixture.close();
  }
});

test('worker preserves a valid code and sends no other recovered error fields', async () => {
  const originalReply = {
    error: { code: 'legacy_operation_failed', message: PERSISTED_REPLY_MESSAGE_CANARY }
  };
  const recovery = startPendingReplyRecovery(originalReply);
  try {
    await finishPendingReplyRecovery(recovery);
    assert.deepEqual(recovery.relay.replyValues[0]?.reply, {
      error: { code: 'legacy_operation_failed' }
    });
    assert.deepEqual(
      recovery.fixture.store.getRelayMessage(recovery.messageId)?.reply,
      originalReply
    );
  } finally {
    recovery.fixture.close();
  }
});

test('worker uses the fallback code for null, non-string, and blank recovered codes', async () => {
  for (const code of [null, 17, '  '] as const) {
    const originalReply = {
      error: { code, message: PERSISTED_REPLY_MESSAGE_CANARY }
    };
    const recovery = startPendingReplyRecovery(originalReply);
    try {
      await finishPendingReplyRecovery(recovery);
      assert.deepEqual(recovery.relay.replyValues[0]?.reply, {
        error: { code: 'operator_error' }
      });
      assert.deepEqual(
        recovery.fixture.store.getRelayMessage(recovery.messageId)?.reply,
        originalReply
      );
    } finally {
      recovery.fixture.close();
    }
  }
});

test('worker does not send a malformed recovered error payload', async () => {
  const originalReply = { error: null };
  const recovery = startPendingReplyRecovery(originalReply);
  try {
    await assert.rejects(recovery.running, /Persisted Relay reply is invalid\./);
    assert.equal(recovery.relay.replyCount, 0);
    assert.equal(
      recovery.fixture.store.getRelayMessage(recovery.messageId)?.state,
      'reply_pending'
    );
    assert.deepEqual(
      recovery.fixture.store.getRelayMessage(recovery.messageId)?.reply,
      originalReply
    );
    assertRecoveryLogsContainNoPersistedData(recovery);
  } finally {
    recovery.fixture.close();
  }
});

test('worker leaves recovered output replies unchanged', async () => {
  const originalReply = { output: { durable: true } };
  const recovery = startPendingReplyRecovery(originalReply);
  try {
    await finishPendingReplyRecovery(recovery);
    assert.deepEqual(recovery.relay.replyValues[0]?.reply, originalReply);
    assert.deepEqual(
      recovery.fixture.store.getRelayMessage(recovery.messageId)?.reply,
      originalReply
    );
  } finally {
    recovery.fixture.close();
  }
});

test('worker sends fresh Operator error replies unchanged', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    relay.inbox.push(messageResponse({ message_id: MESSAGE_ID, body: MESSAGE_BODY }));
    const freshReply = {
      error: { code: 'invalid_request', message: 'Fresh Operator error message.' }
    };
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => freshReply,
      () => {},
      workerOptions()
    );
    const running = worker.run();
    await waitFor(() => fixture.store.getRelayMessage(MESSAGE_ID)?.state === 'replied');
    await worker.stop();
    await running;

    assert.deepEqual(relay.replyValues[0]?.reply, freshReply);
    assert.deepEqual(fixture.store.getRelayMessage(MESSAGE_ID)?.reply, freshReply);
  } finally {
    fixture.close();
  }
});

test('worker recovers a received message after reopening the encrypted database', async () => {
  const fixture = createStore();
  try {
    const envelope = { message_id: MESSAGE_ID, body: MESSAGE_BODY };
    fixture.store.recordRelayMessage(MESSAGE_ID, envelope);
    fixture.restart();

    const relay = new MockRelay();
    relay.onAck = () => {
      assert.equal(fixture.store.getRelayMessage(MESSAGE_ID)?.state, 'received');
    };
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async (message) => {
        handled += 1;
        assert.deepEqual(message, envelope);
        return { output: { recovered: true } };
      },
      () => {},
      workerOptions()
    );
    const running = worker.run();
    await waitFor(() => fixture.store.getRelayMessage(MESSAGE_ID)?.state === 'replied');
    await worker.stop();
    await running;

    assert.equal(handled, 1);
    assert.deepEqual(relay.calls.slice(0, 3), ['connect', 'ack', 'reply']);
  } finally {
    fixture.close();
  }
});

test('two workers on the same database never execute one message concurrently', async () => {
  const fixture = createStore();
  try {
    const messageId = 'concurrent-message-canary';
    fixture.store.recordRelayMessage(messageId, { message_id: messageId, body: MESSAGE_BODY });
    const secondStore = fixture.openSecondStore();
    const firstRelay = new MockRelay();
    const secondRelay = new MockRelay();
    let releaseHandler!: () => void;
    let markHandlerStarted!: () => void;
    const handlerStarted = new Promise<void>((resolve) => {
      markHandlerStarted = resolve;
    });
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let handlerCalls = 0;
    const handler = async () => {
      handlerCalls += 1;
      markHandlerStarted();
      await handlerGate;
      return { output: { done: true } };
    };
    const firstWorker = new RelayWorker(
      firstRelay,
      fixture.store,
      handler,
      () => {},
      workerOptions({ leaseDurationMs: 600, handlerTimeoutMs: 2_000 })
    );
    const secondWorker = new RelayWorker(
      secondRelay,
      secondStore,
      handler,
      () => {},
      workerOptions({ leaseDurationMs: 600, handlerTimeoutMs: 2_000 })
    );

    const firstRun = firstWorker.run();
    const secondRun = secondWorker.run();
    await handlerStarted;
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.equal(fixture.store.getRelayMessage(messageId)?.state, 'processing');
    assert.equal(handlerCalls, 1);

    releaseHandler();
    await waitFor(() => fixture.store.getRelayMessage(messageId)?.state === 'replied');
    await Promise.all([firstWorker.stop(), secondWorker.stop()]);
    await Promise.all([firstRun, secondRun]);

    assert.equal(handlerCalls, 1);
    assert.equal(secondRelay.calls.includes('ack'), false);
    assert.equal(secondRelay.calls.includes('reply'), false);
  } finally {
    fixture.close();
  }
});

test('lost ACK and reply responses retry idempotently without rerunning the handler', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    relay.inbox.push(messageResponse({ message_id: MESSAGE_ID, body: MESSAGE_BODY }));
    const acceptedAcks = new Set<string>();
    const acceptedReplies = new Map<string, RelayReply>();
    relay.onAck = (messageId) => {
      acceptedAcks.add(messageId);
      if (relay.ackCount === 1) throw new RelayClientError('ack', 'transient');
    };
    relay.onReply = (messageId, reply) => {
      acceptedReplies.set(messageId, reply);
      if (relay.replyCount === 1) throw new RelayClientError('reply', 'transient');
    };
    let handled = 0;
    const delays: number[] = [];
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => {
        handled += 1;
        return { output: { accepted: true } };
      },
      () => {},
      workerOptions(),
      async (delayMs) => {
        delays.push(delayMs);
      }
    );
    const running = worker.run();
    await waitFor(() => fixture.store.getRelayMessage(MESSAGE_ID)?.state === 'replied');
    await worker.stop();
    await running;

    assert.equal(relay.ackCount, 2);
    assert.equal(relay.replyCount, 2);
    assert.equal(acceptedAcks.size, 1);
    assert.equal(acceptedReplies.size, 1);
    assert.equal(handled, 1);
    assert.deepEqual(relay.replyValues[0], relay.replyValues[1]);
  } finally {
    fixture.close();
  }
});

test('transient retries increase to the configured delay cap and preserve pending work on exhaustion', async () => {
  const fixture = createStore();
  try {
    fixture.store.recordRelayMessage(MESSAGE_ID, { message_id: MESSAGE_ID, body: MESSAGE_BODY });
    const relay = new MockRelay();
    relay.onAck = () => {
      throw new RelayClientError('ack', 'transient');
    };
    const delays: number[] = [];
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => ({ output: {} }),
      () => {},
      workerOptions({
        initialBackoffMs: 10,
        maximumBackoffMs: 16,
        maximumConsecutiveRetries: 3
      }),
      async (delayMs) => {
        delays.push(delayMs);
      }
    );

    await assert.rejects(worker.run(), /retries_exhausted/);
    const pending = fixture.store.getRelayMessage(MESSAGE_ID);
    assert.equal(relay.ackCount, 4);
    assert.equal(relay.reconnectCount, 3);
    assert.deepEqual(delays, [10, 16, 16]);
    assert.equal(pending?.state, 'received');
    assert.equal(pending?.leaseOwner, null);
    assert.equal(pending?.attempts, 4);
  } finally {
    fixture.close();
  }
});

test('permanent protocol failures stop without retry and preserve the pending message', async () => {
  const fixture = createStore();
  try {
    fixture.store.recordRelayMessage(MESSAGE_ID, { message_id: MESSAGE_ID, body: MESSAGE_BODY });
    const relay = new MockRelay();
    relay.onAck = () => {
      throw new RelayClientError('ack', 'permanent');
    };
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => ({ output: {} }),
      () => {},
      workerOptions()
    );

    await assert.rejects(worker.run(), /permanent_relay_failure/);
    const pending = fixture.store.getRelayMessage(MESSAGE_ID);
    assert.equal(relay.reconnectCount, 0);
    assert.equal(pending?.state, 'received');
    assert.equal(pending?.leaseOwner, null);
  } finally {
    fixture.close();
  }
});

test('shutdown aborts a stalled poll and bounds a cooperative active handler', async () => {
  const pollFixture = createStore();
  try {
    const relay = new MockRelay();
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    relay.pollHandler = (options) =>
      new Promise((_resolve, reject) => {
        pollStarted();
        options?.signal?.addEventListener(
          'abort',
          () => reject(new RelayClientError('poll', 'transient')),
          { once: true }
        );
      });
    const worker = new RelayWorker(
      relay,
      pollFixture.store,
      async () => ({ output: {} }),
      () => {},
      workerOptions()
    );
    const running = worker.run();
    await started;
    await worker.stop();
    await running;
    assert.equal(relay.calls.includes('ack'), false);
  } finally {
    pollFixture.close();
  }

  const handlerFixture = createStore();
  try {
    const relay = new MockRelay();
    relay.inbox.push(messageResponse({ message_id: MESSAGE_ID, body: MESSAGE_BODY }));
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    const worker = new RelayWorker(
      relay,
      handlerFixture.store,
      async (_message, signal) =>
        new Promise((_resolve, reject) => {
          handlerStarted();
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      () => {},
      workerOptions({ shutdownGraceMs: 20, handlerTimeoutMs: 500 })
    );
    const running = worker.run();
    await started;
    await assert.rejects(worker.stop(), /processing_indeterminate/);
    await assert.rejects(running, /processing_indeterminate/);
    assert.equal(handlerFixture.store.getRelayMessage(MESSAGE_ID)?.state, 'indeterminate');
  } finally {
    handlerFixture.close();
  }
});

test('malformed inbox responses are not acknowledged or persisted', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    const invalidText = `not-json-${MESSAGE_ID}-${MESSAGE_BODY}`;
    relay.inbox.push({ content: [{ type: 'text', text: invalidText }] });
    const logs: Array<{
      event: RelayWorkerLogEvent;
      diagnostics?: RelayInboxDiagnostics;
    }> = [];
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => ({ output: {} }),
      (event, diagnostics) => logs.push({ event, diagnostics }),
      workerOptions()
    );

    await assert.rejects(worker.run(), /malformed_inbox_response/);
    assert.equal(relay.ackCount, 0);
    assert.deepEqual(fixture.store.listRecoverableRelayMessages(), []);
    const malformed = logs.filter((entry) => entry.event === 'malformed_inbox_response');
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].diagnostics?.textJson[0].status, 'invalid');
    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes(invalidText), false);
    assert.equal(serializedLogs.includes(MESSAGE_ID), false);
    assert.equal(serializedLogs.includes(MESSAGE_BODY), false);
  } finally {
    fixture.close();
  }
});

test('inbox JSON in a non-text MCP block is rejected without ACK or persistence', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    const messageId = 'non-text-block-message-id-canary';
    const body = 'non-text-block-body-canary';
    relay.inbox.push({
      content: [{
        type: 'resource',
        text: JSON.stringify({ item: { message_id: messageId, body } })
      }]
    });
    const logs: Array<{
      event: RelayWorkerLogEvent;
      diagnostics?: RelayInboxDiagnostics;
    }> = [];
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => {
        handled++;
        return { output: {} };
      },
      (event, diagnostics) => logs.push({ event, diagnostics }),
      workerOptions()
    );

    await assert.rejects(worker.run(), /malformed_inbox_response/);

    assert.equal(handled, 0);
    assert.equal(relay.ackCount, 0);
    assert.deepEqual(fixture.store.listRecoverableRelayMessages(), []);
    const malformed = logs.filter((entry) => entry.event === 'malformed_inbox_response');
    assert.equal(malformed.length, 1);
    assert.deepEqual(malformed[0].diagnostics?.contentBlockTypes, ['resource']);
    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes(messageId), false);
    assert.equal(serializedLogs.includes(body), false);
  } finally {
    fixture.close();
  }
});

test('structuredContent-only inbox results are diagnosed but never processed or acknowledged', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    const messageId = 'structured-message-id-canary';
    const body = 'structured-message-body-canary';
    relay.inbox.push(
      { content: [], structuredContent: { item: { message_id: messageId, body } } },
      { content: [], structuredContent: { item: { message_id: messageId, body } } },
      { content: [], structuredContent: { item: { message_id: messageId, body } } },
      { content: [], structuredContent: { item: { message_id: messageId, body } } },
      { content: [], structuredContent: { item: { message_id: messageId, body } } }
    );
    const logs: Array<{
      event: RelayWorkerLogEvent;
      diagnostics?: RelayInboxDiagnostics;
    }> = [];
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => {
        handled++;
        return { output: {} };
      },
      (event, diagnostics) => logs.push({ event, diagnostics }),
      workerOptions()
    );

    const running = worker.run();
    await waitFor(() => relay.calls.filter((call) => call === 'poll').length >= 5);
    await worker.stop();
    await running;

    const diagnostics = logs.filter(
      (entry) => entry.event === 'unparsed_inbox_response'
    );
    assert.equal(diagnostics.length, 3);
    assert.equal(diagnostics[0].diagnostics?.structuredContentExists, true);
    assert.equal(diagnostics[0].diagnostics?.itemMessageIdFound, true);
    assert.equal(handled, 0);
    assert.equal(relay.ackCount, 0);
    assert.deepEqual(fixture.store.listRecoverableRelayMessages(), []);
    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes(messageId), false);
    assert.equal(serializedLogs.includes(body), false);
  } finally {
    fixture.close();
  }
});

test('empty inbox responses remain no-message polls without diagnostics or ACKs', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    const logs: Array<{
      event: RelayWorkerLogEvent;
      diagnostics?: RelayInboxDiagnostics;
    }> = [];
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => {
        handled++;
        return { output: {} };
      },
      (event, diagnostics) => logs.push({ event, diagnostics }),
      workerOptions()
    );
    const running = worker.run();
    await waitFor(() => relay.calls.includes('poll'));
    await worker.stop();
    await running;

    assert.equal(handled, 0);
    assert.equal(relay.ackCount, 0);
    assert.equal(
      logs.some((entry) =>
        entry.event === 'malformed_inbox_response' ||
        entry.event === 'unparsed_inbox_response'
      ),
      false
    );
    assert.deepEqual(fixture.store.listRecoverableRelayMessages(), []);
  } finally {
    fixture.close();
  }
});

test('item:null inbox responses are valid empty polls in text and structured content', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    const emptyBoth = {
      ...messageResponse(null),
      structuredContent: { item: null }
    };
    const emptyStructuredOnly = {
      content: [],
      structuredContent: { item: null }
    };
    relay.inbox.push(
      emptyBoth,
      emptyStructuredOnly,
      emptyBoth,
      emptyStructuredOnly
    );
    const logs: Array<{
      event: RelayWorkerLogEvent;
      diagnostics?: RelayInboxDiagnostics;
    }> = [];
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => {
        handled++;
        return { output: {} };
      },
      (event, diagnostics) => logs.push({ event, diagnostics }),
      workerOptions()
    );

    const running = worker.run();
    await waitFor(() => relay.calls.filter((call) => call === 'poll').length >= 5);
    await worker.stop();
    await running;

    assert.equal(handled, 0);
    assert.equal(relay.ackCount, 0);
    assert.equal(
      logs.some((entry) =>
        entry.event === 'malformed_inbox_response' ||
        entry.event === 'unparsed_inbox_response'
      ),
      false
    );
    assert.deepEqual(fixture.store.listRecoverableRelayMessages(), []);
  } finally {
    fixture.close();
  }
});

test('conflicting null and message inbox representations remain malformed', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    relay.inbox.push({
      ...messageResponse({ message_id: 'conflicting-item-canary', body: 'body-canary' }),
      structuredContent: { item: null }
    });
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => ({ output: {} }),
      () => {},
      workerOptions()
    );

    await assert.rejects(worker.run(), /malformed_inbox_response/);
    assert.equal(relay.ackCount, 0);
    assert.deepEqual(fixture.store.listRecoverableRelayMessages(), []);
  } finally {
    fixture.close();
  }
});

test('same Relay message ID with a different payload fails closed', async () => {
  const fixture = createStore();
  try {
    const relay = new MockRelay();
    relay.inbox.push(
      messageResponse({ message_id: MESSAGE_ID, body: 'first-payload' }),
      messageResponse({ message_id: MESSAGE_ID, body: 'conflicting-payload' })
    );
    let handled = 0;
    const worker = new RelayWorker(
      relay,
      fixture.store,
      async () => {
        handled += 1;
        return { output: { accepted: true } };
      },
      () => {},
      workerOptions()
    );

    await assert.rejects(worker.run(), /storage_or_protocol_failure/);
    assert.equal(handled, 1);
    assert.equal(relay.replyCount, 1);
    assert.equal(relay.ackCount, 1);
  } finally {
    fixture.close();
  }
});
