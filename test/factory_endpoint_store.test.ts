import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { OperatorDatabase } from '../src/persistence/database';
import {
  FactoryIdempotencyConflictError,
  FactoryEndpointStore,
  OperatorIdempotencyConflictError,
  OperatorIdempotencyLeaseError,
  safeRelayErrorForLog
} from '../src/persistence/factory_endpoint_store';
import { EncryptedJson, RelayCrypto } from '../src/persistence/relay_crypto';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const TEST_MASTER_KEY_BYTES = Buffer.from(
  Array.from({ length: 32 }, (_unused, index) => (index * 7 + 19) % 256)
);
const TEST_MASTER_KEY = TEST_MASTER_KEY_BYTES.toString('base64');
const WRONG_MASTER_KEY = Buffer.alloc(32, 0x3c).toString('base64');
const CREDENTIALS = {
  relay: 'relay-token-canary-8f6b',
  factory: 'factory-token-canary-4a2d',
  app: 'app-token-canary-91ce',
  inbound: 'inbound-secret-canary-3e71',
  request: 'request-body-canary-b572',
  reply: 'reply-body-canary-201d',
  relayMessageId: 'relay-message-id-canary-0102',
  secondRelayMessageId: 'relay-message-id-canary-0103',
  order: 'order-id-canary-2f4a',
  delivery: 'delivery-id-canary-9d16',
  webhook: 'webhook-id-canary-7321',
  event: 'event-id-canary-650c'
} as const;
const DATABASE_BACKUP_CONTEXT = 'factory-endpoint:v1:encrypted-database-backup';
const DATABASE_BACKUP_FORMAT = 'northstar-factory-relay-database-backup-v1';
const LEGACY_KEY_CHECK_CONTEXT = 'factory-endpoint:v1:storage-key-check';
const LEGACY_KEY_CHECK_VALUE = 'northstar-factory-relay-storage-key-v1';

function withDatabase(
  run: (dbPath: string, db: OperatorDatabase, closeDb: () => void) => void
): void {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-factory-store-'));
  const dbPath = path.join(tempDir, 'operator.db');
  let db: OperatorDatabase | undefined;
  let closed = false;
  const closeDb = (): void => {
    if (closed || !db) return;
    db.close();
    closed = true;
  };
  try {
    db = new OperatorDatabase(dbPath);
    run(dbPath, db, closeDb);
  } finally {
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function withDatabaseAsync(
  run: (dbPath: string, db: OperatorDatabase, closeDb: () => void) => Promise<void>
): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-factory-store-'));
  const dbPath = path.join(tempDir, 'operator.db');
  const db = new OperatorDatabase(dbPath);
  let closed = false;
  const closeDb = (): void => {
    if (closed) return;
    db.close();
    closed = true;
  };
  try {
    await run(dbPath, db, closeDb);
  } finally {
    try {
      closeDb();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

function namedCanaries(): Array<{ name: string; bytes: Buffer }> {
  return [
    ...Object.entries(CREDENTIALS).map(([name, value]) => ({
      name,
      bytes: Buffer.from(value, 'utf8')
    })),
    { name: 'base64 storage key', bytes: Buffer.from(TEST_MASTER_KEY, 'utf8') },
    { name: 'decoded storage key', bytes: TEST_MASTER_KEY_BYTES }
  ];
}

function assertNoPlaintextCanaries(
  dbPath: string,
  requiredSidecars: readonly ('-wal' | '-shm' | '-journal')[] = []
): void {
  const paths = [
    dbPath,
    `${dbPath}-wal`,
    `${dbPath}-shm`,
    `${dbPath}-journal`
  ];
  assert.ok(fs.existsSync(dbPath), 'database file must exist before scanning');
  for (const suffix of requiredSidecars) {
    assert.ok(fs.existsSync(`${dbPath}${suffix}`), `${suffix} must exist when its journal mode is active`);
  }

  for (const filePath of paths) {
    if (!fs.existsSync(filePath)) continue;
    const file = fs.readFileSync(filePath);
    for (const canary of namedCanaries()) {
      assert.equal(
        file.includes(canary.bytes),
        false,
        `Plaintext ${canary.name} canary found in ${path.basename(filePath)}`
      );
    }
  }
}

function makeEnvelope(messageId: string = CREDENTIALS.relayMessageId) {
  return {
    message_id: messageId,
    kind: 'call',
    tool: 'submit_order',
    args: {
      order_id: CREDENTIALS.order,
      request_text: CREDENTIALS.request,
      world: {
        factory_token: CREDENTIALS.factory,
        app_token: CREDENTIALS.app,
        inbound_secret: CREDENTIALS.inbound
      }
    },
    relay_key: CREDENTIALS.relay
  };
}

function storeSecretRecords(store: FactoryEndpointStore): void {
  const envelope = makeEnvelope();
  assert.equal(store.recordRelayMessage(CREDENTIALS.relayMessageId, envelope), true);
  const ownerId = 'factory-store-test-owner';
  assert.equal(
    store.claimRelayMessage(CREDENTIALS.relayMessageId, ownerId, 60_000).status,
    'claimed'
  );
  store.transitionRelayMessage(CREDENTIALS.relayMessageId, ownerId, { state: 'acked' });
  store.transitionRelayMessage(
    CREDENTIALS.relayMessageId,
    ownerId,
    { state: 'processing', incrementAttempts: true }
  );
  store.transitionRelayMessage(
    CREDENTIALS.relayMessageId,
    ownerId,
    { state: 'reply_pending', reply: { output: CREDENTIALS.reply } }
  );

  const order = store.claimIdempotency('order_id', CREDENTIALS.order, envelope);
  assert.equal(order.created, true);
  store.updateIdempotencyResult('order_id', CREDENTIALS.order, {
    progress: CREDENTIALS.reply,
    secret: CREDENTIALS.factory
  });
  store.finalizeIdempotency('order_id', CREDENTIALS.order, 'completed', {
    result: CREDENTIALS.reply,
    secret: CREDENTIALS.inbound
  });
  const delivery = store.claimIdempotency('request_id', CREDENTIALS.delivery, {
    request_text: CREDENTIALS.request,
    app_token: CREDENTIALS.app
  });
  assert.equal(delivery.created, true);
  store.updateIdempotencyResult('request_id', CREDENTIALS.delivery, {
    progress: CREDENTIALS.reply,
    secret: CREDENTIALS.app
  });
  store.finalizeIdempotency('request_id', CREDENTIALS.delivery, 'completed', {
    result: CREDENTIALS.reply,
    secret: CREDENTIALS.inbound
  });
  store.claimIdempotency('webhook_id', CREDENTIALS.webhook, { secret: CREDENTIALS.inbound });
  store.claimIdempotency('event_id', CREDENTIALS.event, { body: CREDENTIALS.request });
}

function createLegacyDatabase(dbPath: string, corruptSecondMessage = false): void {
  const db = new OperatorDatabase(dbPath);
  const crypto = new RelayCrypto(TEST_MASTER_KEY);
  try {
    db.db.exec(`
      DROP TABLE factory_relay_messages;
      DROP TABLE factory_endpoint_idempotency;

      CREATE TABLE factory_relay_messages (
        message_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('received', 'acked', 'processing', 'reply_pending', 'replied')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT,
        key_version INTEGER NOT NULL,
        message_nonce TEXT NOT NULL,
        message_ciphertext TEXT NOT NULL,
        message_auth_tag TEXT NOT NULL,
        reply_nonce TEXT,
        reply_ciphertext TEXT,
        reply_auth_tag TEXT,
        received_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX idx_factory_relay_messages_recovery
        ON factory_relay_messages(state, received_at);

      CREATE TABLE factory_endpoint_idempotency (
        namespace TEXT NOT NULL,
        identifier_hmac TEXT NOT NULL,
        state TEXT NOT NULL,
        key_version INTEGER NOT NULL,
        request_nonce TEXT NOT NULL,
        request_ciphertext TEXT NOT NULL,
        request_auth_tag TEXT NOT NULL,
        result_nonce TEXT,
        result_ciphertext TEXT,
        result_auth_tag TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (namespace, identifier_hmac)
      );
    `);

    const keyCheck = crypto.encryptJson(LEGACY_KEY_CHECK_VALUE, LEGACY_KEY_CHECK_CONTEXT);
    db.db
      .prepare(
        `INSERT INTO factory_endpoint_key_check (
          singleton_id, key_version, nonce, ciphertext, auth_tag
        ) VALUES (1, ?, ?, ?, ?)`
      )
      .run(keyCheck.keyVersion, keyCheck.nonce, keyCheck.ciphertext, keyCheck.authTag);

    const insertMessage = db.db.prepare(
      `INSERT INTO factory_relay_messages (
        message_id, state, attempts, last_error_code, key_version,
        message_nonce, message_ciphertext, message_auth_tag,
        reply_nonce, reply_ciphertext, reply_auth_tag, received_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();
    for (const [index, messageId] of [
      CREDENTIALS.relayMessageId,
      CREDENTIALS.secondRelayMessageId
    ].entries()) {
      const encryptedMessage = crypto.encryptJson(
        makeEnvelope(messageId),
        `factory-relay:v1:message:${messageId}`
      );
      const encryptedReply =
        index === 0
          ? crypto.encryptJson(
              { output: CREDENTIALS.reply },
              `factory-relay:v1:reply:${messageId}`
            )
          : undefined;
      insertMessage.run(
        messageId,
        index === 0 ? 'reply_pending' : 'processing',
        index + 1,
        null,
        encryptedMessage.keyVersion,
        encryptedMessage.nonce,
        encryptedMessage.ciphertext,
        encryptedMessage.authTag,
        encryptedReply?.nonce ?? null,
        encryptedReply?.ciphertext ?? null,
        encryptedReply?.authTag ?? null,
        now,
        now
      );
    }

    const identifierHmac = crypto.identifierHmac('order_id', CREDENTIALS.order);
    const request = crypto.encryptJson(
      { body: CREDENTIALS.request },
      `factory-endpoint:v1:request:order_id:${identifierHmac}`
    );
    db.db
      .prepare(
        `INSERT INTO factory_endpoint_idempotency (
          namespace, identifier_hmac, state, key_version,
          request_nonce, request_ciphertext, request_auth_tag,
          result_nonce, result_ciphertext, result_auth_tag, created_at, updated_at
        ) VALUES ('order_id', ?, 'processing', ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`
      )
      .run(
        identifierHmac,
        request.keyVersion,
        request.nonce,
        request.ciphertext,
        request.authTag,
        now,
        now
      );

    if (corruptSecondMessage) {
      db.db
        .prepare(
          `UPDATE factory_relay_messages
           SET message_ciphertext = ?
           WHERE message_id = ?`
        )
        .run('corrupt-ciphertext', CREDENTIALS.secondRelayMessageId);
    }
  } finally {
    crypto.destroy();
    db.close();
  }
}

function readEncryptedBackup(backupPath: string): DatabaseSyncType {
  const record = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as
    EncryptedJson & { format: string };
  assert.equal(record.format, DATABASE_BACKUP_FORMAT);
  const serialized = new RelayCrypto(TEST_MASTER_KEY).decryptBytes(
    record,
    DATABASE_BACKUP_CONTEXT
  );
  const db = new DatabaseSync(':memory:');
  try {
    db.deserialize(serialized);
    assert.equal(
      (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check,
      'ok'
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  } finally {
    serialized.fill(0);
  }
}

interface LegacyIdempotencyTestRecord {
  namespace: string;
  identifier: string;
  state: 'processing' | 'completed' | 'failed_unknown_external' | 'failed_retryable';
  request: unknown;
  progress?: unknown;
}

class FailingMigrationRelayCrypto extends RelayCrypto {
  failOnMetadataCall = Number.POSITIVE_INFINITY;
  private metadataCalls = 0;

  override metadataHmac(
    domain: Parameters<RelayCrypto['metadataHmac']>[0],
    fields: Parameters<RelayCrypto['metadataHmac']>[1]
  ): string {
    this.metadataCalls += 1;
    if (this.metadataCalls === this.failOnMetadataCall) {
      throw new Error('Simulated migration metadata authentication failure.');
    }
    return super.metadataHmac(domain, fields);
  }

  resetMetadataCalls(): void {
    this.metadataCalls = 0;
  }
}

function createPreOperatorIdempotencySchema(
  db: OperatorDatabase,
  crypto: RelayCrypto,
  records: readonly LegacyIdempotencyTestRecord[]
): void {
  db.db.exec(`
    DROP TABLE factory_endpoint_idempotency;
    CREATE TABLE factory_endpoint_idempotency (
      namespace TEXT NOT NULL CHECK (namespace IN ('order_id', 'request_id', 'webhook_id', 'event_id')),
      identifier_hmac TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('processing', 'completed', 'failed_unknown_external', 'failed_retryable')),
      key_version INTEGER NOT NULL,
      request_nonce TEXT NOT NULL,
      request_ciphertext TEXT NOT NULL,
      request_auth_tag TEXT NOT NULL,
      result_nonce TEXT,
      result_ciphertext TEXT,
      result_auth_tag TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata_mac TEXT NOT NULL,
      PRIMARY KEY (namespace, identifier_hmac)
    );
  `);

  const insert = db.db.prepare(
    `INSERT INTO factory_endpoint_idempotency (
      namespace, identifier_hmac, state, key_version,
      request_nonce, request_ciphertext, request_auth_tag,
      result_nonce, result_ciphertext, result_auth_tag,
      created_at, updated_at, metadata_mac
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const record of records) {
    const identifierHmac = crypto.identifierHmac(record.namespace, record.identifier);
    const request = crypto.encryptJson(
      record.request,
      `factory-endpoint:v1:request:${record.namespace}:${identifierHmac}`
    );
    const progress =
      record.progress === undefined
        ? undefined
        : crypto.encryptJson(
            record.progress,
            `factory-endpoint:v1:result:${record.namespace}:${identifierHmac}`
          );
    const createdAt = '2026-12-25T00:00:00.000Z';
    const metadata = [
      record.namespace,
      identifierHmac,
      record.state,
      request.keyVersion,
      request.nonce,
      request.ciphertext,
      request.authTag,
      progress?.nonce ?? null,
      progress?.ciphertext ?? null,
      progress?.authTag ?? null,
      createdAt,
      createdAt
    ];
    const metadataMac = crypto.metadataHmac('factory-idempotency', metadata);
    if (
      !['order_id', 'request_id', 'webhook_id', 'event_id'].includes(record.namespace)
    ) {
      db.db.exec('PRAGMA ignore_check_constraints = ON');
    }
    try {
      insert.run(
        record.namespace,
        identifierHmac,
        record.state,
        request.keyVersion,
        request.nonce,
        request.ciphertext,
        request.authTag,
        progress?.nonce ?? null,
        progress?.ciphertext ?? null,
        progress?.authTag ?? null,
        createdAt,
        createdAt,
        metadataMac
      );
    } finally {
      db.db.exec('PRAGMA ignore_check_constraints = OFF');
    }
  }
}

function concurrentOperatorClaims(
  dbPath: string,
  namespace: 'operator_run_id' | 'operator_event_id' | 'operator_stop_id',
  identifier: string,
  request: unknown
): Promise<Array<{ status: string }>> {
  const sharedBarrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3);
  const modulePaths = {
    database: require.resolve('../src/persistence/database'),
    crypto: require.resolve('../src/persistence/relay_crypto'),
    store: require.resolve('../src/persistence/factory_endpoint_store')
  };
  const script = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { OperatorDatabase } = require(workerData.modules.database);
    const { RelayCrypto } = require(workerData.modules.crypto);
    const { FactoryEndpointStore } = require(workerData.modules.store);
    let db;
    let crypto;
    try {
      const barrier = new Int32Array(workerData.barrier);
      if (workerData.workerIndex === 1) {
        while (Atomics.load(barrier, 0) < 1) Atomics.wait(barrier, 0, 0);
      }
      db = new OperatorDatabase(workerData.dbPath);
      db.db.exec('PRAGMA busy_timeout = 10000');
      crypto = new RelayCrypto(workerData.storageKey);
      const store = new FactoryEndpointStore(db, crypto);
      Atomics.store(barrier, workerData.workerIndex, 1);
      Atomics.notify(barrier, workerData.workerIndex);
      Atomics.add(barrier, 2, 1);
      Atomics.notify(barrier, 2);
      while (Atomics.load(barrier, 2) < 2) Atomics.wait(barrier, 2, 1);
      const result = store.claimOperatorIdempotency(
        workerData.namespace,
        workerData.identifier,
        workerData.request,
        60000
      );
      parentPort.postMessage(result);
    } catch (error) {
      const barrier = new Int32Array(workerData.barrier);
      Atomics.store(barrier, 0, 1);
      Atomics.store(barrier, 2, 2);
      Atomics.notify(barrier, 0);
      Atomics.notify(barrier, 1);
      Atomics.notify(barrier, 2);
      parentPort.postMessage({ workerError: error instanceof Error ? error.message : String(error) });
    } finally {
      crypto?.destroy();
      db?.close();
    }
  `;
  return Promise.all(
    Array.from({ length: 2 }, (_unused, workerIndex) =>
      new Promise<{ status: string }>((resolve, reject) => {
        const worker = new Worker(script, {
          eval: true,
          workerData: {
            dbPath,
            namespace,
            identifier,
            request,
            storageKey: TEST_MASTER_KEY,
            barrier: sharedBarrier,
            workerIndex,
            modules: modulePaths
          }
        });
        let result: { status: string } | undefined;
        let workerError: Error | undefined;
        worker.once('message', (message: { status?: string; workerError?: string }) => {
          if (message.workerError) {
            workerError = new Error(message.workerError);
          } else if (message.status) {
            result = { status: message.status };
          } else {
            workerError = new Error('Operator claim worker returned an invalid result.');
          }
        });
        worker.once('error', (error) => {
          workerError = error;
        });
        worker.once('exit', (code) => {
          if (workerError) {
            reject(workerError);
          } else if (code !== 0) {
            reject(new Error(`Operator claim worker exited with code ${code}.`));
          } else if (result) {
            resolve(result);
          } else {
            reject(new Error('Operator claim worker exited without returning a result.'));
          }
        });
      })
    )
  );
}

test('relay persistence: secrets and raw Relay IDs stay encrypted across WAL writes and restart', () => {
  withDatabase((dbPath, db, closeDb) => {
    const journalMode = db.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(journalMode.journal_mode.toLowerCase(), 'wal');
    const store = new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY));
    storeSecretRecords(store);

    const messageColumns = db.db
      .prepare('PRAGMA table_info(factory_relay_messages)')
      .all() as Array<{ name: string }>;
    assert.equal(messageColumns.some((column) => column.name === 'message_id'), false);
    const storedIds = db.db
      .prepare('SELECT message_id_hmac FROM factory_relay_messages')
      .all() as Array<{ message_id_hmac: string }>;
    assert.equal(JSON.stringify(storedIds).includes(CREDENTIALS.relayMessageId), false);
    assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);

    closeDb();
    assertNoPlaintextCanaries(dbPath);

    const restartedDb = new OperatorDatabase(dbPath);
    try {
      const restartedStore = new FactoryEndpointStore(
        restartedDb,
        new RelayCrypto(TEST_MASTER_KEY)
      );
      const recovered = restartedStore.getRelayMessage(CREDENTIALS.relayMessageId);
      assert.deepEqual(recovered?.envelope, makeEnvelope());
      assert.equal(recovered?.messageId, CREDENTIALS.relayMessageId);
      assert.equal(recovered?.state, 'reply_pending');
      assert.equal(recovered?.attempts, 1);
      assert.deepEqual(recovered?.reply, { output: CREDENTIALS.reply });

      const completed = restartedStore.getIdempotencyRecord('order_id', CREDENTIALS.order);
      assert.equal(completed?.state, 'completed');
      assert.deepEqual(completed?.result, {
        result: CREDENTIALS.reply,
        secret: CREDENTIALS.inbound
      });
      const completedDelivery = restartedStore.getIdempotencyRecord(
        'request_id',
        CREDENTIALS.delivery
      );
      assert.equal(completedDelivery?.state, 'completed');
      assert.deepEqual(completedDelivery?.result, {
        result: CREDENTIALS.reply,
        secret: CREDENTIALS.inbound
      });

      restartedStore.recordRelayMessage(CREDENTIALS.secondRelayMessageId, makeEnvelope());
      assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);
      restartedDb.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);
    } finally {
      restartedDb.close();
      assertNoPlaintextCanaries(dbPath);
    }
  });
});

test('relay persistence: rollback-journal files contain no plaintext canaries', () => {
  withDatabase((dbPath, db, closeDb) => {
    const mode = db.db.prepare('PRAGMA journal_mode=PERSIST').get() as
      | { journal_mode: string }
      | undefined;
    assert.equal(mode?.journal_mode.toLowerCase(), 'persist');

    const store = new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY));
    storeSecretRecords(store);

    assertNoPlaintextCanaries(dbPath, ['-journal']);
    closeDb();
    assertNoPlaintextCanaries(dbPath, ['-journal']);
  });
});

test('relay persistence: restart derives stable encryption, ID, and metadata HMACs', () => {
  withDatabase((dbPath, db, closeDb) => {
    const firstCrypto = new RelayCrypto(TEST_MASTER_KEY);
    const firstStore = new FactoryEndpointStore(db, firstCrypto);
    firstStore.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope());
    const ownerId = 'restart-test-owner';
    firstStore.claimRelayMessage(CREDENTIALS.relayMessageId, ownerId, 60_000);
    firstStore.transitionRelayMessage(CREDENTIALS.relayMessageId, ownerId, { state: 'acked' });
    const firstIndex = firstCrypto.identifierHmac('order_id', CREDENTIALS.order);
    const firstRelayIndex = firstCrypto.identifierHmac('relay_message', CREDENTIALS.relayMessageId);
    firstCrypto.destroy();
    closeDb();

    const restartedDb = new OperatorDatabase(dbPath);
    const restartedCrypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const restartedStore = new FactoryEndpointStore(restartedDb, restartedCrypto);
      assert.equal(
        restartedStore.getRelayMessage(CREDENTIALS.relayMessageId)?.state,
        'acked'
      );
      assert.equal(
        restartedCrypto.identifierHmac('order_id', CREDENTIALS.order),
        firstIndex
      );
      assert.equal(
        restartedCrypto.identifierHmac('relay_message', CREDENTIALS.relayMessageId),
        firstRelayIndex
      );
      restartedStore.transitionRelayMessage(
        CREDENTIALS.relayMessageId,
        ownerId,
        { state: 'processing', incrementAttempts: true }
      );
      assert.equal(
        restartedStore.getRelayMessage(CREDENTIALS.relayMessageId)?.attempts,
        1
      );
    } finally {
      restartedCrypto.destroy();
      restartedDb.close();
    }
  });
});

test('relay persistence: lease ownership metadata is authenticated before recovery decisions', () => {
  withDatabase((_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const store = new FactoryEndpointStore(db, crypto);
      store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope());
      store.claimRelayMessage(CREDENTIALS.relayMessageId, 'lease-auth-owner', 60_000);
      const messageIdHmac = crypto.identifierHmac(
        'relay_message',
        CREDENTIALS.relayMessageId
      );
      db.db
        .prepare('UPDATE factory_relay_messages SET lease_owner = ? WHERE message_id_hmac = ?')
        .run('tampered-owner', messageIdHmac);

      assert.throws(
        () => store.listRecoverableRelayMessages(),
        /recovery metadata failed authentication/
      );
    } finally {
      crypto.destroy();
    }
  });
});

test('relay lease release succeeds only for its current unexpired owner', () => {
  withDatabase((_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const store = new FactoryEndpointStore(db, crypto);
      store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope());
      assert.equal(
        store.claimRelayMessage(CREDENTIALS.relayMessageId, 'valid-release-owner', 60_000).status,
        'claimed'
      );

      assert.equal(
        store.releaseRelayMessageLease(CREDENTIALS.relayMessageId, 'valid-release-owner'),
        true
      );
      const released = store.getRelayMessage(CREDENTIALS.relayMessageId);
      assert.equal(released?.state, 'received');
      assert.equal(released?.leaseOwner, null);
      assert.equal(released?.leaseExpiresAt, null);
    } finally {
      crypto.destroy();
    }
  });
});

test('relay lease release rejects an expired owner and preserves a newer owner lease', async () => {
  await withDatabaseAsync(async (_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const store = new FactoryEndpointStore(db, crypto);
      store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope());
      assert.equal(
        store.claimRelayMessage(CREDENTIALS.relayMessageId, 'expired-owner', 10).status,
        'claimed'
      );
      const expiredLease = store.getRelayMessage(CREDENTIALS.relayMessageId)?.leaseExpiresAt;
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(
        store.releaseRelayMessageLease(CREDENTIALS.relayMessageId, 'expired-owner'),
        false
      );
      assert.equal(
        store.getRelayMessage(CREDENTIALS.relayMessageId)?.leaseExpiresAt,
        expiredLease
      );

      assert.equal(
        store.claimRelayMessage(CREDENTIALS.relayMessageId, 'replacement-owner', 60_000).status,
        'claimed'
      );
      const replacementLease = store.getRelayMessage(CREDENTIALS.relayMessageId);
      assert.equal(replacementLease?.leaseOwner, 'replacement-owner');
      assert.equal(
        store.releaseRelayMessageLease(CREDENTIALS.relayMessageId, 'expired-owner'),
        false
      );
      const afterStaleRelease = store.getRelayMessage(CREDENTIALS.relayMessageId);
      assert.equal(afterStaleRelease?.leaseOwner, 'replacement-owner');
      assert.equal(afterStaleRelease?.leaseExpiresAt, replacementLease?.leaseExpiresAt);
    } finally {
      crypto.destroy();
    }
  });
});

test('relay lease release rejects a different active owner', () => {
  withDatabase((_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const store = new FactoryEndpointStore(db, crypto);
      store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope());
      assert.equal(
        store.claimRelayMessage(CREDENTIALS.relayMessageId, 'current-owner', 60_000).status,
        'claimed'
      );
      const currentLease = store.getRelayMessage(CREDENTIALS.relayMessageId);

      assert.equal(
        store.releaseRelayMessageLease(CREDENTIALS.relayMessageId, 'different-owner'),
        false
      );
      const afterRejectedRelease = store.getRelayMessage(CREDENTIALS.relayMessageId);
      assert.equal(afterRejectedRelease?.leaseOwner, 'current-owner');
      assert.equal(afterRejectedRelease?.leaseExpiresAt, currentLease?.leaseExpiresAt);
    } finally {
      crypto.destroy();
    }
  });
});

test('relay lease migration authenticates old metadata and makes interrupted processing indeterminate', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-factory-lease-migration-'));
  const dbPath = path.join(tempDir, 'operator.db');
  let db = new OperatorDatabase(dbPath);
  let crypto = new RelayCrypto(TEST_MASTER_KEY);
  try {
    const store = new FactoryEndpointStore(db, crypto);
    const messageId = CREDENTIALS.relayMessageId;
    const envelope = makeEnvelope(messageId);
    store.recordRelayMessage(messageId, envelope);
    const ownerId = 'pre-lease-migration-owner';
    store.claimRelayMessage(messageId, ownerId, 60_000);
    store.transitionRelayMessage(messageId, ownerId, { state: 'acked' });
    store.transitionRelayMessage(messageId, ownerId, { state: 'processing' });

    const row = db.db
      .prepare('SELECT * FROM factory_relay_messages WHERE message_id_hmac = ?')
      .get(crypto.identifierHmac('relay_message', messageId)) as {
        message_id_hmac: string;
        state: string;
        attempts: number;
        last_error_code: string | null;
        key_version: number;
        message_nonce: string;
        message_ciphertext: string;
        message_auth_tag: string;
        reply_nonce: string | null;
        reply_ciphertext: string | null;
        reply_auth_tag: string | null;
        received_at: string;
        updated_at: string;
      };
    const legacyMetadata = [
      row.message_id_hmac,
      row.state,
      row.attempts,
      row.last_error_code,
      row.key_version,
      row.message_nonce,
      row.message_ciphertext,
      row.message_auth_tag,
      row.reply_nonce,
      row.reply_ciphertext,
      row.reply_auth_tag,
      row.received_at,
      row.updated_at
    ];
    db.db
      .prepare('UPDATE factory_relay_messages SET metadata_mac = ? WHERE message_id_hmac = ?')
      .run(crypto.metadataHmac('relay-message', legacyMetadata), row.message_id_hmac);
    db.db.exec(`
      ALTER TABLE factory_relay_messages DROP COLUMN lease_owner;
      ALTER TABLE factory_relay_messages DROP COLUMN lease_expires_at;
    `);
    crypto.destroy();
    db.close();

    db = new OperatorDatabase(dbPath);
    crypto = new RelayCrypto(TEST_MASTER_KEY);
    const migratedStore = new FactoryEndpointStore(db, crypto);
    assert.ok(migratedStore.migrationBackupPath);
    assert.ok(fs.existsSync(migratedStore.migrationBackupPath));
    const migrated = migratedStore.getRelayMessage(messageId);
    assert.equal(migrated?.state, 'indeterminate');
    assert.equal(migrated?.leaseOwner, null);
    assert.equal(migrated?.leaseExpiresAt, null);
    assert.deepEqual(migrated?.envelope, envelope);
  } finally {
    crypto.destroy();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('relay lease migration failure rolls back, preserves its encrypted backup, and rejects partial schema', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-factory-lease-migration-fail-'));
  const dbPath = path.join(tempDir, 'operator.db');
  let db = new OperatorDatabase(dbPath);
  const crypto = new RelayCrypto(TEST_MASTER_KEY);
  try {
    const store = new FactoryEndpointStore(db, crypto);
    const messageId = CREDENTIALS.relayMessageId;
    store.recordRelayMessage(messageId, makeEnvelope(messageId));
    const messageIdHmac = crypto.identifierHmac('relay_message', messageId);
    const row = db.db
      .prepare('SELECT * FROM factory_relay_messages WHERE message_id_hmac = ?')
      .get(messageIdHmac) as {
        message_id_hmac: string;
        state: string;
        attempts: number;
        last_error_code: string | null;
        key_version: number;
        message_nonce: string;
        message_ciphertext: string;
        message_auth_tag: string;
        reply_nonce: string | null;
        reply_ciphertext: string | null;
        reply_auth_tag: string | null;
        received_at: string;
        updated_at: string;
      };
    const legacyMetadata = [
      row.message_id_hmac,
      row.state,
      row.attempts,
      row.last_error_code,
      row.key_version,
      row.message_nonce,
      row.message_ciphertext,
      row.message_auth_tag,
      row.reply_nonce,
      row.reply_ciphertext,
      row.reply_auth_tag,
      row.received_at,
      row.updated_at
    ];
    db.db
      .prepare('UPDATE factory_relay_messages SET metadata_mac = ? WHERE message_id_hmac = ?')
      .run(crypto.metadataHmac('relay-message', legacyMetadata), messageIdHmac);
    db.db.exec(`
      ALTER TABLE factory_relay_messages DROP COLUMN lease_owner;
      ALTER TABLE factory_relay_messages DROP COLUMN lease_expires_at;
      CREATE TRIGGER fail_lease_migration_update
      BEFORE UPDATE ON factory_relay_messages
      BEGIN
        SELECT RAISE(ABORT, 'injected lease migration failure');
      END;
    `);

    assert.throws(
      () => new FactoryEndpointStore(db, crypto),
      /injected lease migration failure/
    );
    assert.equal(
      (db.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
        .integrity_check,
      'ok'
    );
    let columns = db.db
      .prepare('PRAGMA table_info(factory_relay_messages)')
      .all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === 'lease_owner'), false);
    assert.equal(columns.some((column) => column.name === 'lease_expires_at'), false);
    const originalRow = db.db
      .prepare(
        'SELECT message_id_hmac, state, metadata_mac FROM factory_relay_messages WHERE message_id_hmac = ?'
      )
      .get(messageIdHmac) as {
        message_id_hmac: string;
        state: string;
        metadata_mac: string;
      };
    assert.equal(originalRow.message_id_hmac, row.message_id_hmac);
    assert.equal(originalRow.state, row.state);
    assert.equal(
      originalRow.metadata_mac,
      crypto.metadataHmac('relay-message', legacyMetadata)
    );

    const backupName = fs
      .readdirSync(tempDir)
      .find((name) => name.endsWith('.backup.enc'));
    assert.ok(backupName, 'encrypted pre-migration backup must remain available');
    const backupPath = path.join(tempDir, backupName);
    const backupBytes = fs.readFileSync(backupPath);
    for (const canary of namedCanaries()) {
      assert.equal(backupBytes.includes(canary.bytes), false, `Backup contains ${canary.name}`);
    }
    const backupDb = readEncryptedBackup(backupPath);
    try {
      const backupColumns = backupDb
        .prepare('PRAGMA table_info(factory_relay_messages)')
        .all() as Array<{ name: string }>;
      assert.equal(backupColumns.some((column) => column.name === 'lease_owner'), false);
      const backupRow = backupDb
        .prepare('SELECT message_id_hmac, state FROM factory_relay_messages')
        .get() as { message_id_hmac: string; state: string };
      assert.equal(backupRow.message_id_hmac, row.message_id_hmac);
      assert.equal(backupRow.state, row.state);
    } finally {
      backupDb.close();
    }

    db.close();
    db = new OperatorDatabase(dbPath);
    db.db.exec(`
      DROP TRIGGER fail_lease_migration_update;
      ALTER TABLE factory_relay_messages ADD COLUMN lease_owner TEXT;
    `);
    assert.throws(
      () => new FactoryEndpointStore(db, crypto),
      /partial lease migration/
    );
  } finally {
    crypto.destroy();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('relay persistence: missing, wrong, and corrupted keys or records fail closed', () => {
  assert.throws(
    () => new RelayCrypto(undefined),
    (error: Error) => error.message.includes('SIMHOURS_STORAGE_KEY')
  );
  assert.throws(
    () => new RelayCrypto('not-a-valid-key'),
    (error: Error) => error.message.includes('SIMHOURS_STORAGE_KEY')
  );

  withDatabase((dbPath, db, closeDb) => {
    const store = new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY));
    store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope());
    store.claimIdempotency('order_id', CREDENTIALS.order, { request: CREDENTIALS.request });
    closeDb();

    const restartedDb = new OperatorDatabase(dbPath);
    try {
      assert.throws(
        () => new FactoryEndpointStore(restartedDb, new RelayCrypto(undefined)),
        /SIMHOURS_STORAGE_KEY/
      );
      const relayHmac = new RelayCrypto(TEST_MASTER_KEY).identifierHmac(
        'relay_message',
        CREDENTIALS.relayMessageId
      );
      const stateWithoutKey = restartedDb.db
        .prepare('SELECT state FROM factory_relay_messages WHERE message_id_hmac = ?')
        .get(relayHmac) as { state: string } | undefined;
      assert.equal(stateWithoutKey?.state, 'received');

      assert.throws(
        () => new FactoryEndpointStore(restartedDb, new RelayCrypto(WRONG_MASTER_KEY)),
        /failed authentication or decoding/
      );
      const row = restartedDb.db
        .prepare('SELECT message_ciphertext FROM factory_relay_messages WHERE message_id_hmac = ?')
        .get(relayHmac) as { message_ciphertext: string };
      const ciphertext = Buffer.from(row.message_ciphertext, 'base64');
      ciphertext[0] ^= 0x01;
      restartedDb.db
        .prepare('UPDATE factory_relay_messages SET message_ciphertext = ? WHERE message_id_hmac = ?')
        .run(ciphertext.toString('base64'), relayHmac);

      const correctKeyStore = new FactoryEndpointStore(
        restartedDb,
        new RelayCrypto(TEST_MASTER_KEY)
      );
      assert.throws(
        () => correctKeyStore.getRelayMessage(CREDENTIALS.relayMessageId),
        /metadata failed authentication/
      );
    } finally {
      restartedDb.close();
    }
  });
});

test('relay recovery: tampered control metadata is rejected before recovery decisions', () => {
  withDatabase((_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    const store = new FactoryEndpointStore(db, crypto);
    store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope());
    const messageIdHmac = crypto.identifierHmac('relay_message', CREDENTIALS.relayMessageId);
    const original = db.db
      .prepare('SELECT * FROM factory_relay_messages WHERE message_id_hmac = ?')
      .get(messageIdHmac) as Record<string, SQLInputValue>;

    const mutations: Array<[string, SQLInputValue]> = [
      ['state', 'replied'],
      ['attempts', 99],
      ['last_error_code', 'operation_failed'],
      ['received_at', '2099-01-01T00:00:00.000Z'],
      ['updated_at', '2099-01-01T00:00:00.000Z'],
      ['message_ciphertext', 'altered-ciphertext'],
      ['metadata_mac', '0'.repeat(64)]
    ];
    for (const [column, value] of mutations) {
      db.db
        .prepare(`UPDATE factory_relay_messages SET ${column} = ? WHERE message_id_hmac = ?`)
        .run(value, messageIdHmac);
      assert.throws(() => store.listRecoverableRelayMessages(), /authentication/);
      const assignments = Object.keys(original)
        .filter((key) => key !== 'message_id_hmac')
        .map((key) => `${key} = ?`)
        .join(', ');
      const values = Object.keys(original)
        .filter((key) => key !== 'message_id_hmac')
        .map((key) => original[key]);
      db.db
        .prepare(`UPDATE factory_relay_messages SET ${assignments} WHERE message_id_hmac = ?`)
        .run(...values, messageIdHmac);
    }

    const replacementHmac = 'a'.repeat(64);
    db.db
      .prepare('UPDATE factory_relay_messages SET message_id_hmac = ? WHERE message_id_hmac = ?')
      .run(replacementHmac, messageIdHmac);
    assert.throws(
      () => store.recordRelayMessage(CREDENTIALS.secondRelayMessageId, makeEnvelope()),
      /authentication/
    );
    db.db
      .prepare('UPDATE factory_relay_messages SET message_id_hmac = ? WHERE message_id_hmac = ?')
      .run(messageIdHmac, replacementHmac);
  });
});

test('factory idempotency: tampered status and timestamps fail before duplicate decisions', () => {
  withDatabase((_dbPath, db) => {
    const store = new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY));
    store.claimIdempotency('order_id', CREDENTIALS.order, { body: CREDENTIALS.request });
    store.updateIdempotencyResult('order_id', CREDENTIALS.order, {
      progress: CREDENTIALS.reply
    });
    const original = db.db
      .prepare('SELECT * FROM factory_endpoint_idempotency WHERE namespace = ?')
      .get('order_id') as Record<string, SQLInputValue>;

    for (const [column, value] of [
      ['state', 'completed'],
      ['created_at', '2099-01-01T00:00:00.000Z'],
      ['updated_at', '2099-01-01T00:00:00.000Z'],
      ['request_ciphertext', 'altered-request'],
      ['result_ciphertext', 'altered-result'],
      ['metadata_mac', 'f'.repeat(64)]
    ] as const) {
      db.db
        .prepare(`UPDATE factory_endpoint_idempotency SET ${column} = ? WHERE namespace = ?`)
        .run(value, 'order_id');
      assert.throws(
        () => store.claimIdempotency('order_id', CREDENTIALS.order, { body: 'retry' }),
        /authentication/
      );
      const assignments = Object.keys(original)
        .filter((key) => key !== 'namespace' && key !== 'identifier_hmac')
        .map((key) => `${key} = ?`)
        .join(', ');
      const values = Object.keys(original)
        .filter((key) => key !== 'namespace' && key !== 'identifier_hmac')
        .map((key) => original[key]);
      db.db
        .prepare(
          `UPDATE factory_endpoint_idempotency SET ${assignments}
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .run(
          ...values,
          original.namespace,
          original.identifier_hmac
        );
    }

    const originalIdentifierHmac = String(original.identifier_hmac);
    const replacementIdentifierHmac = 'e'.repeat(64);
    db.db
      .prepare(
        `UPDATE factory_endpoint_idempotency
         SET identifier_hmac = ? WHERE namespace = ?`
      )
      .run(replacementIdentifierHmac, 'order_id');
    assert.throws(
      () => store.claimIdempotency('order_id', CREDENTIALS.order, { body: 'retry' }),
      /authentication/
    );
    db.db
      .prepare(
        `UPDATE factory_endpoint_idempotency
         SET identifier_hmac = ? WHERE namespace = ?`
      )
      .run(originalIdentifierHmac, 'order_id');
  });
});

test('factory idempotency: duplicates are stable and conflicting payloads fail closed', () => {
  withDatabase((_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    const store = new FactoryEndpointStore(db, crypto);
    assert.equal(store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope()), true);
    assert.equal(store.recordRelayMessage(CREDENTIALS.relayMessageId, makeEnvelope()), false);

    const first = store.claimIdempotency('request_id', CREDENTIALS.delivery, {
      body: CREDENTIALS.request,
      nested: { first: 1, second: 2 }
    });
    const duplicate = store.claimIdempotency('request_id', CREDENTIALS.delivery, {
      nested: { second: 2, first: 1 },
      body: CREDENTIALS.request
    });
    assert.equal(first.created, true);
    assert.equal(duplicate.created, false);
    assert.deepEqual(duplicate.record.request, {
      body: CREDENTIALS.request,
      nested: { first: 1, second: 2 }
    });
    assert.throws(
      () =>
        store.claimIdempotency('request_id', CREDENTIALS.delivery, {
          body: 'different retry body'
        }),
      (error: unknown) => {
        assert.ok(error instanceof FactoryIdempotencyConflictError);
        assert.equal(error.message.includes(CREDENTIALS.delivery), false);
        assert.equal(error.message.includes('different retry body'), false);
        return true;
      }
    );
    assert.deepEqual(
      store.getIdempotencyRecord('request_id', CREDENTIALS.delivery)?.request,
      {
        body: CREDENTIALS.request,
        nested: { first: 1, second: 2 }
      }
    );

    const ids = db.db
      .prepare('SELECT identifier_hmac FROM factory_endpoint_idempotency')
      .all() as Array<{ identifier_hmac: string }>;
    const indexText = JSON.stringify(ids);
    for (const identifier of [
      CREDENTIALS.order,
      CREDENTIALS.delivery,
      CREDENTIALS.webhook,
      CREDENTIALS.event,
      CREDENTIALS.relayMessageId
    ]) {
      assert.equal(indexText.includes(identifier), false);
    }
    assert.equal(
      crypto.identifierHmac('request_id', CREDENTIALS.delivery),
      crypto.identifierHmac('request_id', CREDENTIALS.delivery)
    );
    assert.notEqual(
      crypto.identifierHmac('request_id', CREDENTIALS.delivery),
      crypto.identifierHmac('webhook_id', CREDENTIALS.delivery)
    );
  });
});

test('factory idempotency: encrypted progress recovers after restart and remains mutable only while processing', () => {
  withDatabase((dbPath, db, closeDb) => {
    const request = {
      order_id: CREDENTIALS.order,
      world: {
        factory_token: CREDENTIALS.factory,
        app_token: CREDENTIALS.app
      }
    };
    const store = new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY));
    assert.equal(store.claimIdempotency('order_id', CREDENTIALS.order, request).created, true);
    store.updateIdempotencyResult('order_id', CREDENTIALS.order, {
      internal_progress: CREDENTIALS.reply,
      protected_value: CREDENTIALS.inbound
    });
    assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);
    closeDb();
    assertNoPlaintextCanaries(dbPath);

    const restartedDb = new OperatorDatabase(dbPath);
    try {
      const restartedStore = new FactoryEndpointStore(
        restartedDb,
        new RelayCrypto(TEST_MASTER_KEY)
      );
      const recovered = restartedStore.getIdempotencyRecord('order_id', CREDENTIALS.order);
      assert.equal(recovered?.state, 'processing');
      assert.deepEqual(recovered?.request, request);
      assert.deepEqual(recovered?.result, {
        internal_progress: CREDENTIALS.reply,
        protected_value: CREDENTIALS.inbound
      });

      const duplicate = restartedStore.claimIdempotency('order_id', CREDENTIALS.order, request);
      assert.equal(duplicate.created, false);
      assert.throws(
        () =>
          restartedStore.claimIdempotency('order_id', CREDENTIALS.order, {
            ...request,
            request_text: 'conflicting retry'
          }),
        FactoryIdempotencyConflictError
      );

      restartedStore.updateIdempotencyResult('order_id', CREDENTIALS.order, {
        internal_progress: 'recovered',
        protected_value: CREDENTIALS.inbound
      });
      restartedStore.finalizeIdempotency('order_id', CREDENTIALS.order, 'completed');
      assert.deepEqual(
        restartedStore.getIdempotencyRecord('order_id', CREDENTIALS.order)?.result,
        {
          internal_progress: 'recovered',
          protected_value: CREDENTIALS.inbound
        }
      );
      assert.throws(
        () =>
          restartedStore.updateIdempotencyResult('order_id', CREDENTIALS.order, {
            internal_progress: 'must-not-overwrite'
          }),
        /not in processing state/
      );
      assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);
    } finally {
      restartedDb.close();
      assertNoPlaintextCanaries(dbPath);
    }
  });
});

test('Operator idempotency namespaces are isolated from each other and Factory event_id', () => {
  withDatabase((_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const store = new FactoryEndpointStore(db, crypto);
      const sharedIdentifier = 'same-identifier-across-namespaces';
      const request = { value: CREDENTIALS.request };
      const runClaim = store.claimOperatorIdempotency(
        'operator_run_id',
        sharedIdentifier,
        request,
        60_000
      );
      const eventClaim = store.claimOperatorIdempotency(
        'operator_event_id',
        sharedIdentifier,
        request,
        60_000
      );
      const stopClaim = store.claimOperatorIdempotency(
        'operator_stop_id',
        sharedIdentifier,
        request,
        60_000
      );
      const factoryEvent = store.claimIdempotency('event_id', sharedIdentifier, request);

      assert.equal(runClaim.status, 'claimed');
      assert.equal(eventClaim.status, 'claimed');
      assert.equal(stopClaim.status, 'claimed');
      assert.equal(factoryEvent.created, true);
      const storedNamespaces = db.db
        .prepare('SELECT namespace FROM factory_endpoint_idempotency')
        .all() as Array<{ namespace: string }>;
      assert.deepEqual(
        storedNamespaces.map((row) => row.namespace).sort(),
        ['event_id', 'operator_event_id', 'operator_run_id', 'operator_stop_id']
      );
    } finally {
      crypto.destroy();
    }
  });
});

test('competing Operator idempotency claims on separate database connections have one owner', async () => {
  await withDatabaseAsync(async (dbPath, db, closeDb) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      new FactoryEndpointStore(db, crypto);
    } finally {
      crypto.destroy();
    }
    closeDb();
    const claims = await concurrentOperatorClaims(
      dbPath,
      'operator_event_id',
      'competing-event-id',
      { body: CREDENTIALS.request }
    );
    assert.deepEqual(
      claims.map((claim) => claim.status).sort(),
      ['claimed', 'in_progress']
    );
  });
});

test('Operator idempotency replays the immutable encrypted response after restart', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-operator-idempotency-'));
  const dbPath = path.join(tempDir, 'operator.db');
  let db = new OperatorDatabase(dbPath);
  let crypto = new RelayCrypto(TEST_MASTER_KEY);
  try {
    let store = new FactoryEndpointStore(db, crypto);
    const identifier = CREDENTIALS.order;
    const request = { brief: CREDENTIALS.request, nested: { client: CREDENTIALS.app } };
    const response = { accepted: true, opaque: CREDENTIALS.reply };
    const claim = store.claimOperatorIdempotency(
      'operator_run_id',
      identifier,
      request,
      60_000
    );
    assert.equal(claim.status, 'claimed');
    if (claim.status !== 'claimed') throw new Error('Expected the first request to claim.');
    store.updateOperatorIdempotencyProgress(
      'operator_run_id',
      identifier,
      claim.ownerId,
      { checkpoint: CREDENTIALS.factory }
    );
    store.completeOperatorIdempotency(
      'operator_run_id',
      identifier,
      claim.ownerId,
      response
    );
    assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);
    crypto.destroy();
    db.close();

    db = new OperatorDatabase(dbPath);
    crypto = new RelayCrypto(TEST_MASTER_KEY);
    store = new FactoryEndpointStore(db, crypto);
    const duplicate = store.claimOperatorIdempotency(
      'operator_run_id',
      identifier,
      request,
      60_000
    );
    assert.deepEqual(duplicate, { status: 'completed', response });
    assert.deepEqual(
      store.getIdempotencyRecord('operator_run_id', identifier)?.response,
      response
    );
    assert.throws(
      () =>
        store.claimOperatorIdempotency(
          'operator_run_id',
          identifier,
          { ...request, brief: 'different request' },
          60_000
        ),
      OperatorIdempotencyConflictError
    );
    assert.throws(
      () =>
        store.completeOperatorIdempotency(
          'operator_run_id',
          identifier,
          'stale-owner',
          { accepted: false }
        ),
      OperatorIdempotencyLeaseError
    );
    assert.deepEqual(
      store.getIdempotencyRecord('operator_run_id', identifier)?.response,
      response
    );
    assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);
  } finally {
    crypto.destroy();
    db.close();
    assertNoPlaintextCanaries(dbPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Operator idempotency detects active duplicates and rejects stale-owner writes', async () => {
  await withDatabaseAsync(async (_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const store = new FactoryEndpointStore(db, crypto);
      const identifier = CREDENTIALS.delivery;
      const request = { event: CREDENTIALS.request };
      const claim = store.claimOperatorIdempotency(
        'operator_event_id',
        identifier,
        request,
        35
      );
      assert.equal(claim.status, 'claimed');
      if (claim.status !== 'claimed') throw new Error('Expected the first request to claim.');

      assert.deepEqual(
        store.claimOperatorIdempotency(
          'operator_event_id',
          identifier,
          request,
          35
        ),
        { status: 'in_progress', leaseExpiresAt: claim.leaseExpiresAt }
      );
      assert.throws(
        () =>
          store.updateOperatorIdempotencyProgress(
            'operator_event_id',
            identifier,
            'wrong-owner',
            { checkpoint: 'must-not-store' }
          ),
        OperatorIdempotencyLeaseError
      );
      assert.throws(
        () =>
          store.completeOperatorIdempotency(
            'operator_event_id',
            identifier,
            'wrong-owner',
            { handled: true }
          ),
        OperatorIdempotencyLeaseError
      );

      await new Promise((resolve) => setTimeout(resolve, 55));
      assert.equal(
        store.renewOperatorIdempotencyLease(
          'operator_event_id',
          identifier,
          claim.ownerId,
          35
        ),
        false
      );
      assert.throws(
        () =>
          store.updateOperatorIdempotencyProgress(
            'operator_event_id',
            identifier,
            claim.ownerId,
            { checkpoint: 'stale-write' }
          ),
        OperatorIdempotencyLeaseError
      );
      assert.throws(
        () =>
          store.completeOperatorIdempotency(
            'operator_event_id',
            identifier,
            claim.ownerId,
            { handled: true }
          ),
        OperatorIdempotencyLeaseError
      );

      assert.deepEqual(
        store.claimOperatorIdempotency(
          'operator_event_id',
          identifier,
          request,
          35
        ),
        { status: 'indeterminate' }
      );
      const recovered = store.getIdempotencyRecord('operator_event_id', identifier);
      assert.equal(recovered?.state, 'indeterminate');
      assert.equal(Object.hasOwn(recovered ?? {}, 'response'), false);
    } finally {
      crypto.destroy();
    }
  });
});

test('Operator idempotency migration preserves encrypted Factory rows and does not promote progress', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-operator-idempotency-migrate-'));
  const dbPath = path.join(tempDir, 'operator.db');
  let db = new OperatorDatabase(dbPath);
  let crypto = new RelayCrypto(TEST_MASTER_KEY);
  try {
    new FactoryEndpointStore(db, crypto);
    createPreOperatorIdempotencySchema(db, crypto, [
      {
        namespace: 'event_id',
        identifier: CREDENTIALS.event,
        state: 'processing',
        request: { body: CREDENTIALS.request },
        progress: { checkpoint: CREDENTIALS.reply }
      },
      {
        namespace: 'order_id',
        identifier: CREDENTIALS.order,
        state: 'completed',
        request: { order: CREDENTIALS.order },
        progress: { priorResult: CREDENTIALS.factory }
      }
    ]);
    crypto.destroy();
    db.close();

    db = new OperatorDatabase(dbPath);
    crypto = new RelayCrypto(TEST_MASTER_KEY);
    const migratedStore = new FactoryEndpointStore(db, crypto);
    assert.ok(migratedStore.migrationBackupPath);
    assert.ok(fs.existsSync(migratedStore.migrationBackupPath));
    assert.equal(
      migratedStore.getIdempotencyRecord('event_id', CREDENTIALS.event)?.state,
      'processing'
    );
    assert.deepEqual(
      migratedStore.getIdempotencyRecord('event_id', CREDENTIALS.event)?.result,
      { checkpoint: CREDENTIALS.reply }
    );
    const oldCompleted = migratedStore.getIdempotencyRecord('order_id', CREDENTIALS.order);
    assert.equal(oldCompleted?.state, 'completed');
    assert.deepEqual(oldCompleted?.result, { priorResult: CREDENTIALS.factory });
    assert.equal(Object.hasOwn(oldCompleted ?? {}, 'response'), false);
    const namespaces = db.db
      .prepare('SELECT namespace FROM factory_endpoint_idempotency ORDER BY namespace')
      .all() as Array<{ namespace: string }>;
    assert.deepEqual(
      namespaces.map((row) => row.namespace),
      ['event_id', 'order_id']
    );

    const backupDb = readEncryptedBackup(migratedStore.migrationBackupPath);
    try {
      const backupColumns = backupDb
        .prepare('PRAGMA table_info(factory_endpoint_idempotency)')
        .all() as Array<{ name: string }>;
      assert.equal(backupColumns.some((column) => column.name === 'response_nonce'), false);
      assert.equal(
        (backupDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
          .integrity_check,
        'ok'
      );
    } finally {
      backupDb.close();
    }
    assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);
  } finally {
    crypto.destroy();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Operator idempotency migration failure rolls back and preserves the encrypted backup', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-operator-idempotency-rollback-'));
  const dbPath = path.join(tempDir, 'operator.db');
  let db = new OperatorDatabase(dbPath);
  const crypto = new FailingMigrationRelayCrypto(TEST_MASTER_KEY);
  try {
    new FactoryEndpointStore(db, crypto);
    createPreOperatorIdempotencySchema(db, crypto, [
      {
        namespace: 'event_id',
        identifier: CREDENTIALS.event,
        state: 'processing',
        request: { body: CREDENTIALS.request },
        progress: { checkpoint: CREDENTIALS.reply }
      }
    ]);
    crypto.resetMetadataCalls();
    crypto.failOnMetadataCall = 2;

    assert.throws(
      () => new FactoryEndpointStore(db, crypto),
      /Simulated migration metadata authentication failure/
    );
    assert.equal(
      (db.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
        .integrity_check,
      'ok'
    );
    const columns = db.db
      .prepare('PRAGMA table_info(factory_endpoint_idempotency)')
      .all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === 'response_nonce'), false);
    const originalRows = db.db
      .prepare('SELECT namespace, state FROM factory_endpoint_idempotency')
      .all() as Array<{ namespace: string; state: string }>;
    assert.deepEqual(
      originalRows.map((row) => ({ namespace: row.namespace, state: row.state })),
      [{ namespace: 'event_id', state: 'processing' }]
    );

    const backupName = fs.readdirSync(tempDir).find((name) => name.endsWith('.backup.enc'));
    assert.ok(backupName);
    const backupPath = path.join(tempDir, backupName);
    const backupText = fs.readFileSync(backupPath);
    for (const canary of namedCanaries()) {
      assert.equal(backupText.includes(canary.bytes), false, `Backup contains ${canary.name}`);
    }
    const backupDb = readEncryptedBackup(backupPath);
    try {
      const backupRows = backupDb
        .prepare('SELECT namespace, state FROM factory_endpoint_idempotency')
        .all() as Array<{ namespace: string; state: string }>;
      assert.deepEqual(
        backupRows.map((row) => ({ namespace: row.namespace, state: row.state })),
        originalRows.map((row) => ({ namespace: row.namespace, state: row.state }))
      );
    } finally {
      backupDb.close();
    }

    db.close();
    db = new OperatorDatabase(dbPath);
    const recoveryCrypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      const recoveredStore = new FactoryEndpointStore(db, recoveryCrypto);
      const recovered = recoveredStore.getIdempotencyRecord('event_id', CREDENTIALS.event);
      assert.equal(recovered?.state, 'processing');
      assert.deepEqual(recovered?.result, { checkpoint: CREDENTIALS.reply });
      assert.equal(Object.hasOwn(recovered ?? {}, 'response'), false);
    } finally {
      recoveryCrypto.destroy();
    }
  } finally {
    crypto.destroy();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Operator idempotency rejects a partial schema without changing it', () => {
  withDatabase((_dbPath, db) => {
    const crypto = new RelayCrypto(TEST_MASTER_KEY);
    try {
      new FactoryEndpointStore(db, crypto);
      db.db.exec('ALTER TABLE factory_endpoint_idempotency DROP COLUMN response_nonce');
      const before = (
        db.db.prepare('PRAGMA table_info(factory_endpoint_idempotency)').all() as Array<{
          name: string;
        }>
      )
        .map((column) => column.name)
        .sort();

      assert.throws(
        () => new FactoryEndpointStore(db, crypto),
        /unsupported or partial migration/
      );
      const after = (
        db.db.prepare('PRAGMA table_info(factory_endpoint_idempotency)').all() as Array<{
          name: string;
        }>
      )
        .map((column) => column.name)
        .sort();
      assert.deepEqual(after, before);
      assert.equal(
        (db.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
          .integrity_check,
        'ok'
      );
    } finally {
      crypto.destroy();
    }
  });
});

test('relay migration: creates a unique encrypted backup and prevents automatic legacy replay', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-factory-migration-'));
  const dbPath = path.join(tempDir, 'operator.db');
  createLegacyDatabase(dbPath);
  const db = new OperatorDatabase(dbPath);
  try {
    const store = new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY));
    assert.ok(store.migrationBackupPath);
    assert.ok(fs.existsSync(store.migrationBackupPath));
    assertNoPlaintextCanaries(dbPath, ['-wal', '-shm']);

    const fileNames = fs.readdirSync(tempDir);
    const backups = fileNames.filter((name) => name.endsWith('.backup.enc'));
    assert.equal(backups.length, 1);
    const backupPath = path.join(tempDir, backups[0]);
    const backupText = fs.readFileSync(backupPath);
    for (const canary of namedCanaries()) {
      assert.equal(backupText.includes(canary.bytes), false, `Backup contains ${canary.name}`);
    }

    const backupDb = readEncryptedBackup(backupPath);
    try {
      const oldRows = backupDb
        .prepare('SELECT message_id FROM factory_relay_messages ORDER BY message_id')
        .all() as Array<{ message_id: string }>;
      assert.deepEqual(
        oldRows.map((row) => row.message_id).sort(),
        [CREDENTIALS.relayMessageId, CREDENTIALS.secondRelayMessageId].sort()
      );
    } finally {
      backupDb.close();
    }

    const recoverable = store.listRecoverableRelayMessages();
    assert.deepEqual(recoverable, []);
    const indeterminate = store.listIndeterminateRelayMessages();
    assert.deepEqual(
      indeterminate.map((record) => record.messageId).sort(),
      [CREDENTIALS.relayMessageId, CREDENTIALS.secondRelayMessageId].sort()
    );
    assert.deepEqual(indeterminate[0].envelope, makeEnvelope(indeterminate[0].messageId));
    assert.equal(
      store.getIdempotencyRecord('order_id', CREDENTIALS.order)?.state,
      'failed_unknown_external'
    );
  } finally {
    db.close();
    assertNoPlaintextCanaries(dbPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('relay migration: failed record conversion rolls back and preserves the encrypted backup', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-factory-migration-fail-'));
  const dbPath = path.join(tempDir, 'operator.db');
  createLegacyDatabase(dbPath, true);

  const db = new OperatorDatabase(dbPath);
  assert.throws(
    () => new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY)),
    /failed authentication or decoding/
  );
  db.close();

  const backupPath = path.join(
    tempDir,
    fs.readdirSync(tempDir).find((name) => name.endsWith('.backup.enc')) ?? ''
  );
  assert.ok(fs.existsSync(backupPath), 'encrypted pre-migration backup must remain available');
  const backupBytes = fs.readFileSync(backupPath);
  for (const canary of namedCanaries()) {
    assert.equal(backupBytes.includes(canary.bytes), false, `Backup contains ${canary.name}`);
  }

  const reopenedDb = new OperatorDatabase(dbPath);
  try {
    const columns = reopenedDb.db
      .prepare('PRAGMA table_info(factory_relay_messages)')
      .all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === 'message_id'), true);
    assert.equal(columns.some((column) => column.name === 'message_id_hmac'), false);
    const rows = reopenedDb.db
      .prepare('SELECT message_id FROM factory_relay_messages ORDER BY message_id')
      .all() as Array<{ message_id: string }>;
    assert.deepEqual(
      rows.map((row) => row.message_id).sort(),
      [CREDENTIALS.relayMessageId, CREDENTIALS.secondRelayMessageId].sort()
    );

    const backupDb = readEncryptedBackup(backupPath);
    try {
      const backupRows = backupDb
        .prepare('SELECT message_id FROM factory_relay_messages ORDER BY message_id')
        .all() as Array<{ message_id: string }>;
      assert.equal(backupRows.length, 2);
    } finally {
      backupDb.close();
    }
  } finally {
    reopenedDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('relay logging: secret-bearing exceptions and a future caller log only safe codes', () => {
  withDatabase((_dbPath, db) => {
    const store = new FactoryEndpointStore(db, new RelayCrypto(TEST_MASTER_KEY));
    const captured: string[] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    console.log = (...args: unknown[]) => captured.push(args.map(String).join(' '));
    console.warn = (...args: unknown[]) => captured.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => captured.push(args.map(String).join(' '));

    try {
      let caught: unknown;
      try {
        store.recordRelayMessage(CREDENTIALS.relayMessageId, {
          toJSON() {
            throw new Error(`upstream exception contains ${CREDENTIALS.factory}`);
          }
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof Error);
      assert.equal(caught.message.includes(CREDENTIALS.factory), false);
      assert.equal(caught.message.includes('upstream exception contains'), false);

      // Representative future caller: log a stable category, never the raw error.
      console.error('Relay operation failed', safeRelayErrorForLog(caught));
      console.error(
        'Relay operation failed',
        safeRelayErrorForLog(new Error(`sensitive exception ${CREDENTIALS.inbound}`))
      );
      console.warn(caught);
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }

    assert.equal(captured.some((line) => line.includes(CREDENTIALS.factory)), false);
    assert.equal(captured.some((line) => line.includes(CREDENTIALS.inbound)), false);
    assert.equal(captured.some((line) => line.includes('upstream exception contains')), false);
    assert.ok(captured.some((line) => line.includes('operation_failed')));
  });
});
