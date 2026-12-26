import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { OperatorDatabase } from './database';
import {
  EncryptedJson,
  RelayCrypto,
  RELAY_CRYPTO_KEY_VERSION,
  RELAY_STORAGE_KEY_ENV
} from './relay_crypto';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export type RelayMessageState =
  | 'received'
  | 'acked'
  | 'processing'
  | 'reply_pending'
  | 'replied'
  | 'indeterminate';

export type RelayErrorCode =
  | 'malformed_message'
  | 'ack_failed'
  | 'operation_failed'
  | 'reply_failed'
  | 'storage_failed'
  | 'decryption_failed';

export type FactoryEndpointIdempotencyNamespace =
  | 'order_id'
  | 'request_id'
  | 'webhook_id'
  | 'event_id'
  | 'operator_run_id'
  | 'operator_event_id'
  | 'operator_stop_id';

export type OperatorIdempotencyNamespace =
  | 'operator_run_id'
  | 'operator_event_id'
  | 'operator_stop_id';

export type FactoryEndpointIdempotencyState =
  | 'processing'
  | 'completed'
  | 'failed_unknown_external'
  | 'failed_retryable'
  | 'indeterminate';

interface RelayMessageRow {
  message_id_hmac: string;
  state: RelayMessageState;
  attempts: number;
  last_error_code: RelayErrorCode | null;
  key_version: number;
  message_nonce: string;
  message_ciphertext: string;
  message_auth_tag: string;
  reply_nonce: string | null;
  reply_ciphertext: string | null;
  reply_auth_tag: string | null;
  received_at: string;
  updated_at: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  metadata_mac: string;
}

interface LegacyRelayMessageRow {
  message_id: string;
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
}

interface IdempotencyRow {
  namespace: FactoryEndpointIdempotencyNamespace;
  identifier_hmac: string;
  state: FactoryEndpointIdempotencyState;
  key_version: number;
  request_nonce: string;
  request_ciphertext: string;
  request_auth_tag: string;
  result_nonce: string | null;
  result_ciphertext: string | null;
  result_auth_tag: string | null;
  response_nonce: string | null;
  response_ciphertext: string | null;
  response_auth_tag: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
  metadata_mac: string;
}

interface LegacyIdempotencyRow {
  namespace: FactoryEndpointIdempotencyNamespace;
  identifier_hmac: string;
  state: FactoryEndpointIdempotencyState;
  key_version: number;
  request_nonce: string;
  request_ciphertext: string;
  request_auth_tag: string;
  result_nonce: string | null;
  result_ciphertext: string | null;
  result_auth_tag: string | null;
  created_at: string;
  updated_at: string;
  metadata_mac: string;
}

interface RelayMessagePayload {
  relayMessageId: string;
  envelope: unknown;
}

export interface StoredRelayMessage {
  messageId: string;
  state: RelayMessageState;
  attempts: number;
  lastErrorCode: RelayErrorCode | null;
  envelope: unknown;
  reply?: unknown;
  receivedAt: string;
  updatedAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
}

export type RelayMessageClaimResult =
  | { status: 'claimed'; message: StoredRelayMessage }
  | { status: 'busy' | 'terminal' | 'indeterminate'; message: StoredRelayMessage };

export interface StoredIdempotencyRecord {
  namespace: FactoryEndpointIdempotencyNamespace;
  state: FactoryEndpointIdempotencyState;
  request: unknown;
  result?: unknown;
  response?: unknown;
  createdAt: string;
  updatedAt: string;
}

export type OperatorIdempotencyClaim =
  | { status: 'claimed'; ownerId: string; leaseExpiresAt: string }
  | { status: 'in_progress'; leaseExpiresAt: string }
  | { status: 'completed'; response: unknown }
  | { status: 'indeterminate' };

export class FactoryIdempotencyConflictError extends Error {
  constructor() {
    super('Factory idempotency identifier was reused with a different request.');
    this.name = 'FactoryIdempotencyConflictError';
  }
}

export class OperatorIdempotencyConflictError extends Error {
  constructor() {
    super('Operator idempotency identifier was reused with a different request.');
    this.name = 'OperatorIdempotencyConflictError';
  }
}

export class OperatorIdempotencyLeaseError extends Error {
  constructor() {
    super('Operator idempotency lease is unavailable or expired.');
    this.name = 'OperatorIdempotencyLeaseError';
  }
}

export class RelayMessageLeaseError extends Error {
  constructor() {
    super('Relay message lease is unavailable or expired.');
    this.name = 'RelayMessageLeaseError';
  }
}

export type RelayMessageTransition =
  | { state: 'received' | 'acked' | 'processing'; incrementAttempts?: boolean }
  | { state: 'reply_pending'; reply: unknown; incrementAttempts?: boolean }
  | { state: 'replied' | 'indeterminate'; reply?: unknown; incrementAttempts?: boolean };

const ALLOWED_MESSAGE_TRANSITIONS: Record<RelayMessageState, readonly RelayMessageState[]> = {
  received: ['received', 'acked'],
  acked: ['acked', 'processing'],
  processing: ['processing', 'reply_pending', 'indeterminate'],
  reply_pending: ['reply_pending', 'replied'],
  replied: ['replied'],
  indeterminate: ['indeterminate']
};
const RELAY_MESSAGE_STATES: readonly RelayMessageState[] = [
  'received',
  'acked',
  'processing',
  'reply_pending',
  'replied',
  'indeterminate'
];
const IDEMPOTENCY_STATES: readonly FactoryEndpointIdempotencyState[] = [
  'processing',
  'completed',
  'failed_unknown_external',
  'failed_retryable',
  'indeterminate'
];
const LEGACY_IDEMPOTENCY_NAMESPACES: readonly FactoryEndpointIdempotencyNamespace[] = [
  'order_id',
  'request_id',
  'webhook_id',
  'event_id'
];
const RELAY_ERROR_CODES: readonly RelayErrorCode[] = [
  'malformed_message',
  'ack_failed',
  'operation_failed',
  'reply_failed',
  'storage_failed',
  'decryption_failed'
];
const KEY_CHECK_VALUE = 'northstar-factory-relay-storage-key-v1';
const KEY_CHECK_CONTEXT = 'factory-endpoint:v1:storage-key-check';
const DATABASE_BACKUP_CONTEXT = 'factory-endpoint:v1:encrypted-database-backup';
const DATABASE_BACKUP_FORMAT = 'northstar-factory-relay-database-backup-v1';

function encryptedColumns(value: EncryptedJson): [number, string, string, string] {
  return [value.keyVersion, value.nonce, value.ciphertext, value.authTag];
}

function encryptedJson(
  keyVersion: number,
  nonce: string | null,
  ciphertext: string | null,
  authTag: string | null
): EncryptedJson {
  if (nonce === null || ciphertext === null || authTag === null) {
    throw new Error('Encrypted Relay record is incomplete.');
  }
  if (keyVersion !== RELAY_CRYPTO_KEY_VERSION) {
    throw new Error('Encrypted Relay record uses an unsupported key version.');
  }
  return {
    keyVersion: RELAY_CRYPTO_KEY_VERSION,
    nonce,
    ciphertext,
    authTag
  };
}

function messageContext(
  messageIdHmac: string,
  kind: 'message' | 'reply',
  version: 1 | 2 = 2
): string {
  return version === 1
    ? `factory-relay:v1:${kind}:${messageIdHmac}`
    : `factory-relay:v2:${kind}:${messageIdHmac}`;
}

function legacyMessageContext(messageId: string, kind: 'message' | 'reply'): string {
  return `factory-relay:v1:${kind}:${messageId}`;
}

function idempotencyContext(
  namespace: FactoryEndpointIdempotencyNamespace,
  identifierHmac: string,
  kind: 'request' | 'result' | 'response'
): string {
  return `factory-endpoint:v1:${kind}:${namespace}:${identifierHmac}`;
}

function isOperatorIdempotencyNamespace(
  namespace: FactoryEndpointIdempotencyNamespace
): namespace is OperatorIdempotencyNamespace {
  return namespace === 'operator_run_id' ||
    namespace === 'operator_event_id' ||
    namespace === 'operator_stop_id';
}

function legacyIdempotencyMetadataFields(row: LegacyIdempotencyRow): readonly unknown[] {
  return [
    row.namespace,
    row.identifier_hmac,
    row.state,
    row.key_version,
    row.request_nonce,
    row.request_ciphertext,
    row.request_auth_tag,
    row.result_nonce,
    row.result_ciphertext,
    row.result_auth_tag,
    row.created_at,
    row.updated_at
  ];
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value === null || typeof value !== 'object') return value;

  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonicalizeJson(record[key])])
  );
}

function canonicalJson(value: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error('Factory idempotency request could not be encoded.');
  }
  if (typeof serialized !== 'string') {
    throw new Error('Factory idempotency request could not be encoded.');
  }

  const canonical = JSON.stringify(canonicalizeJson(JSON.parse(serialized) as unknown));
  if (typeof canonical !== 'string') {
    throw new Error('Factory idempotency request could not be encoded.');
  }
  return canonical;
}

function messageMetadataFields(row: RelayMessageRow): readonly unknown[] {
  return [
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
    row.updated_at,
    row.lease_owner,
    row.lease_expires_at
  ];
}

function legacyMessageMetadataFields(row: RelayMessageRow): readonly unknown[] {
  return messageMetadataFields({
    ...row,
    lease_owner: null,
    lease_expires_at: null
  }).slice(0, 13);
}

function idempotencyMetadataFields(row: IdempotencyRow): readonly unknown[] {
  return [
    row.namespace,
    row.identifier_hmac,
    row.state,
    row.key_version,
    row.request_nonce,
    row.request_ciphertext,
    row.request_auth_tag,
    row.result_nonce,
    row.result_ciphertext,
    row.result_auth_tag,
    row.response_nonce,
    row.response_ciphertext,
    row.response_auth_tag,
    row.lease_owner,
    row.lease_expires_at,
    row.created_at,
    row.updated_at
  ];
}

function hasCompleteEncryptedValue(
  nonce: string | null,
  ciphertext: string | null,
  authTag: string | null
): boolean {
  return nonce !== null && ciphertext !== null && authTag !== null;
}

function hasNoEncryptedValue(
  nonce: string | null,
  ciphertext: string | null,
  authTag: string | null
): boolean {
  return nonce === null && ciphertext === null && authTag === null;
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

export function safeRelayErrorForLog(_error: unknown): RelayErrorCode {
  return 'operation_failed';
}

export class FactoryEndpointStore {
  public readonly migrationBackupPath: string | undefined;

  constructor(
    private readonly opDb: OperatorDatabase,
    private readonly relayCrypto: RelayCrypto
  ) {
    this.verifyStorageKey();
    const legacyBackup = this.migrateLegacySchema();
    const relayLeaseBackup = this.migrateRelayLeaseColumns();
    const idempotencyBackup = this.migrateOperatorIdempotencySchema();
    this.migrationBackupPath = legacyBackup ?? relayLeaseBackup ?? idempotencyBackup;
  }

  private verifyStorageKey(): void {
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.opDb.db
        .prepare('SELECT key_version, nonce, ciphertext, auth_tag FROM factory_endpoint_key_check WHERE singleton_id = 1')
        .get() as {
          key_version: number;
          nonce: string;
          ciphertext: string;
          auth_tag: string;
        } | undefined;

      if (existing) {
        if (existing.key_version !== RELAY_CRYPTO_KEY_VERSION) {
          throw new Error('Storage key verifier uses an unsupported key version.');
        }
        const value = this.relayCrypto.decryptJson(
          {
            keyVersion: existing.key_version,
            nonce: existing.nonce,
            ciphertext: existing.ciphertext,
            authTag: existing.auth_tag
          },
          KEY_CHECK_CONTEXT
        );
        if (value !== KEY_CHECK_VALUE) {
          throw new Error(`${RELAY_STORAGE_KEY_ENV} does not match this database.`);
        }
      } else {
        const storedRows = this.opDb.db
          .prepare(
            `SELECT
              (SELECT COUNT(*) FROM factory_relay_messages) +
              (SELECT COUNT(*) FROM factory_endpoint_idempotency) AS count`
          )
          .get() as { count: number | bigint };
        if (Number(storedRows.count) > 0) {
          throw new Error('Storage key verifier is missing for existing encrypted records.');
        }

        const encrypted = this.relayCrypto.encryptJson(KEY_CHECK_VALUE, KEY_CHECK_CONTEXT);
        this.opDb.db
          .prepare(
            `INSERT INTO factory_endpoint_key_check (
              singleton_id, key_version, nonce, ciphertext, auth_tag
            ) VALUES (1, ?, ?, ?, ?)`
          )
          .run(
            encrypted.keyVersion,
            encrypted.nonce,
            encrypted.ciphertext,
            encrypted.authTag
          );
      }
      this.opDb.db.exec('COMMIT');
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  private migrateLegacySchema(): string | undefined {
    const messageColumns = this.tableColumns('factory_relay_messages');
    const idempotencyColumns = this.tableColumns('factory_endpoint_idempotency');
    const messageNeedsMigration =
      !messageColumns.has('message_id_hmac') || !messageColumns.has('metadata_mac');
    const idempotencyNeedsMigration = !idempotencyColumns.has('metadata_mac');

    if (!messageNeedsMigration && !idempotencyNeedsMigration) return undefined;
    if (messageNeedsMigration !== idempotencyNeedsMigration) {
      throw new Error('Factory Relay database has an unsupported partial migration.');
    }

    const backupPath = this.createEncryptedMigrationBackup();
    this.migrateLegacyRows();
    return backupPath;
  }

  private migrateOperatorIdempotencySchema(): string | undefined {
    const db = this.opDb.db;
    const columns = this.tableColumns('factory_endpoint_idempotency');
    const legacyColumns = new Set([
      'namespace',
      'identifier_hmac',
      'state',
      'key_version',
      'request_nonce',
      'request_ciphertext',
      'request_auth_tag',
      'result_nonce',
      'result_ciphertext',
      'result_auth_tag',
      'created_at',
      'updated_at',
      'metadata_mac'
    ]);
    const currentColumns = new Set([
      ...legacyColumns,
      'response_nonce',
      'response_ciphertext',
      'response_auth_tag',
      'lease_owner',
      'lease_expires_at'
    ]);
    const schema = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'factory_endpoint_idempotency'"
      )
      .get() as { sql: string } | undefined;
    if (!schema) throw new Error('Factory idempotency table is missing.');
    const normalizedSchema = schema.sql.toLowerCase().replace(/\s+/g, '');
    const supportsOperatorNamespaces =
      normalizedSchema.includes(
        "namespacein('order_id','request_id','webhook_id','event_id','operator_run_id','operator_event_id','operator_stop_id')"
      ) &&
      normalizedSchema.includes(
        "statein('processing','completed','failed_unknown_external','failed_retryable','indeterminate')"
      );

    if (sameSet(columns, currentColumns) && supportsOperatorNamespaces) return undefined;
    if (
      !sameSet(columns, legacyColumns) ||
      supportsOperatorNamespaces ||
      !normalizedSchema.includes(
        "namespacein('order_id','request_id','webhook_id','event_id')"
      ) ||
      !normalizedSchema.includes(
        "statein('processing','completed','failed_unknown_external','failed_retryable')"
      )
    ) {
      throw new Error('Factory idempotency database has an unsupported or partial migration.');
    }

    const backupPath = this.createEncryptedMigrationBackup();
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db
        .prepare('SELECT * FROM factory_endpoint_idempotency ORDER BY namespace, identifier_hmac')
        .all() as unknown as LegacyIdempotencyRow[];
      for (const row of rows) {
        if (
          !['processing', 'completed', 'failed_unknown_external', 'failed_retryable'].includes(row.state) ||
          !this.relayCrypto.verifyMetadataHmac(
            'factory-idempotency',
            legacyIdempotencyMetadataFields(row),
            row.metadata_mac
          )
        ) {
          throw new Error('Factory idempotency metadata failed verification before migration.');
        }
        this.relayCrypto.decryptJson(
          encryptedJson(
            row.key_version,
            row.request_nonce,
            row.request_ciphertext,
            row.request_auth_tag
          ),
          idempotencyContext(row.namespace, row.identifier_hmac, 'request')
        );
        const hasResult = hasCompleteEncryptedValue(
          row.result_nonce,
          row.result_ciphertext,
          row.result_auth_tag
        );
        if (
          !hasResult &&
          !hasNoEncryptedValue(row.result_nonce, row.result_ciphertext, row.result_auth_tag)
        ) {
          throw new Error('Encrypted Factory result is incomplete.');
        }
        if (hasResult) {
          this.relayCrypto.decryptJson(
            encryptedJson(
              row.key_version,
              row.result_nonce,
              row.result_ciphertext,
              row.result_auth_tag
            ),
            idempotencyContext(row.namespace, row.identifier_hmac, 'result')
          );
        }
      }

      db.exec(
        'ALTER TABLE factory_endpoint_idempotency RENAME TO factory_endpoint_idempotency_pre_operator_v1'
      );
      this.opDb.createFactoryEndpointTables();
      for (const legacy of rows) {
        if (!LEGACY_IDEMPOTENCY_NAMESPACES.includes(legacy.namespace)) {
          throw new Error('Factory idempotency namespace is not supported by the migration.');
        }
        const row: IdempotencyRow = {
          ...legacy,
          response_nonce: null,
          response_ciphertext: null,
          response_auth_tag: null,
          lease_owner: null,
          lease_expires_at: null
        };
        row.metadata_mac = this.relayCrypto.metadataHmac(
          'factory-idempotency',
          idempotencyMetadataFields(row)
        );
        this.insertIdempotencyRow(row);
        this.mapIdempotencyRow(row);
      }
      const copiedCount = db
        .prepare('SELECT COUNT(*) AS count FROM factory_endpoint_idempotency')
        .get() as { count: number | bigint };
      if (Number(copiedCount.count) !== rows.length) {
        throw new Error('Factory idempotency migration row count did not match.');
      }
      db.exec('DROP TABLE factory_endpoint_idempotency_pre_operator_v1');
      db.exec('PRAGMA user_version = 4');
      const integrity = db.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      if (integrity.integrity_check !== 'ok') {
        throw new Error('Factory idempotency migration failed integrity verification.');
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return backupPath;
  }

  private migrateRelayLeaseColumns(): string | undefined {
    const columns = this.tableColumns('factory_relay_messages');
    const hasOwner = columns.has('lease_owner');
    const hasExpiry = columns.has('lease_expires_at');
    if (hasOwner && hasExpiry) return undefined;
    if (hasOwner !== hasExpiry) {
      throw new Error('Factory Relay database has a partial lease migration.');
    }

    const backupPath = this.createEncryptedMigrationBackup();
    const db = this.opDb.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db
        .prepare('SELECT * FROM factory_relay_messages')
        .all() as unknown as RelayMessageRow[];
      for (const row of rows) {
        if (
          !RELAY_MESSAGE_STATES.includes(row.state) ||
          !this.relayCrypto.verifyMetadataHmac(
            'relay-message',
            legacyMessageMetadataFields(row),
            row.metadata_mac
          )
        ) {
          throw new Error('Factory Relay metadata failed verification before lease migration.');
        }
      }

      db.exec(`
        ALTER TABLE factory_relay_messages ADD COLUMN lease_owner TEXT;
        ALTER TABLE factory_relay_messages ADD COLUMN lease_expires_at TEXT;
      `);
      const update = db.prepare(
        `UPDATE factory_relay_messages
         SET state = ?, last_error_code = ?, updated_at = ?, lease_owner = NULL,
             lease_expires_at = NULL, metadata_mac = ?
         WHERE message_id_hmac = ?`
      );
      for (const row of rows) {
        const interrupted = row.state === 'processing';
        const next: RelayMessageRow = {
          ...row,
          state: interrupted ? 'indeterminate' : row.state,
          last_error_code: interrupted ? 'operation_failed' : row.last_error_code,
          updated_at: interrupted ? new Date().toISOString() : row.updated_at,
          lease_owner: null,
          lease_expires_at: null,
          metadata_mac: ''
        };
        next.metadata_mac = this.relayCrypto.metadataHmac(
          'relay-message',
          messageMetadataFields(next)
        );
        update.run(
          next.state,
          next.last_error_code,
          next.updated_at,
          next.metadata_mac,
          next.message_id_hmac
        );
      }
      db.exec('PRAGMA user_version = 3');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return backupPath;
  }

  private tableColumns(tableName: 'factory_relay_messages' | 'factory_endpoint_idempotency'): Set<string> {
    const columns = this.opDb.db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
    return new Set(columns.map((column) => column.name));
  }

  private createEncryptedMigrationBackup(): string {
    const db = this.opDb.db;
    if (typeof db.serialize !== 'function') {
      throw new Error('This Node.js runtime cannot create a safe migration backup.');
    }
    const journalMode = db.prepare('PRAGMA journal_mode').get() as
      | { journal_mode: string }
      | undefined;
    const restoreWal = journalMode?.journal_mode.toLowerCase() === 'wal';
    if (restoreWal) {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
        | { busy: number }
        | undefined;
      if (checkpoint?.busy) {
        throw new Error('Cannot create a safe migration backup while WAL is busy.');
      }
      const mode = db.prepare('PRAGMA journal_mode=DELETE').get() as
        | { journal_mode: string }
        | undefined;
      if (mode?.journal_mode.toLowerCase() !== 'delete') {
        throw new Error('Cannot create a safe migration backup from the active journal mode.');
      }
    }

    let plaintext: Buffer | undefined;
    try {
      const serialized = db.serialize();
      plaintext = Buffer.from(serialized);
      serialized.fill(0);
      const verifier = new DatabaseSync(':memory:');
      try {
        verifier.deserialize(plaintext);
        const integrity = verifier
          .prepare('PRAGMA integrity_check')
          .get() as { integrity_check: string };
        if (integrity.integrity_check !== 'ok') {
          throw new Error('SQLite database snapshot failed integrity verification.');
        }
      } finally {
        verifier.close();
      }

      const encrypted = this.relayCrypto.encryptBytes(plaintext, DATABASE_BACKUP_CONTEXT);
      const backupText = JSON.stringify({
        format: DATABASE_BACKUP_FORMAT,
        ...encrypted
      });
      const backupPath = path.resolve(
        `${this.opDb.dbPath}.factory-relay-migration-${Date.now()}-${randomUUID()}.backup.enc`
      );
      const descriptor = fs.openSync(backupPath, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, backupText, 'utf8');
        fs.fsyncSync(descriptor);
      } catch {
        fs.closeSync(descriptor);
        throw new Error('Encrypted migration backup could not be completed; migration was not started.');
      }
      fs.closeSync(descriptor);
      return backupPath;
    } finally {
      plaintext?.fill(0);
      if (restoreWal) {
        const restoredMode = db.prepare('PRAGMA journal_mode=WAL').get() as
          | { journal_mode: string }
          | undefined;
        if (restoredMode?.journal_mode.toLowerCase() !== 'wal') {
          throw new Error('Database journal mode could not be restored after backup.');
        }
      }
    }
  }

  private migrateLegacyRows(): void {
    const db = this.opDb.db;
    db.exec('PRAGMA secure_delete = ON');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        ALTER TABLE factory_relay_messages RENAME TO factory_relay_messages_legacy_v1;
        ALTER TABLE factory_endpoint_idempotency RENAME TO factory_endpoint_idempotency_legacy_v1;
        DROP INDEX IF EXISTS idx_factory_relay_messages_recovery;
      `);
      this.opDb.createFactoryEndpointTables();

      const legacyMessages = db
        .prepare('SELECT * FROM factory_relay_messages_legacy_v1 ORDER BY received_at ASC')
        .all() as unknown as LegacyRelayMessageRow[];
      for (const legacy of legacyMessages) {
        this.migrateLegacyRelayMessage(legacy);
      }

      const legacyIdempotency = db
        .prepare('SELECT * FROM factory_endpoint_idempotency_legacy_v1')
        .all() as unknown as LegacyIdempotencyRow[];
      for (const legacy of legacyIdempotency) {
        this.migrateLegacyIdempotency(legacy);
      }

      db.exec(`
        DROP TABLE factory_relay_messages_legacy_v1;
        DROP TABLE factory_endpoint_idempotency_legacy_v1;
        PRAGMA user_version = 2;
      `);
      const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (integrity.integrity_check !== 'ok') {
        throw new Error('Factory Relay migration failed integrity verification.');
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { busy: number; log: number; checkpointed: number }
      | undefined;
    if (checkpoint?.busy) {
      throw new Error('Factory Relay migration completed but WAL cleanup is still busy.');
    }
    db.exec('VACUUM');
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  }

  private migrateLegacyRelayMessage(legacy: LegacyRelayMessageRow): void {
    if (
      !RELAY_MESSAGE_STATES.includes(legacy.state as RelayMessageState) ||
      !Number.isInteger(legacy.attempts) ||
      legacy.attempts < 0 ||
      (legacy.last_error_code !== null &&
        !RELAY_ERROR_CODES.includes(legacy.last_error_code as RelayErrorCode))
    ) {
      throw new Error('Legacy Relay message metadata is invalid.');
    }

    const oldPayload = this.relayCrypto.decryptJson(
      encryptedJson(
        legacy.key_version,
        legacy.message_nonce,
        legacy.message_ciphertext,
        legacy.message_auth_tag
      ),
      legacyMessageContext(legacy.message_id, 'message')
    );
    const messageIdHmac = this.relayCrypto.identifierHmac('relay_message', legacy.message_id);
    const encryptedMessage = this.relayCrypto.encryptJson(
      { relayMessageId: legacy.message_id, envelope: oldPayload } satisfies RelayMessagePayload,
      messageContext(messageIdHmac, 'message')
    );

    const hasReply = hasCompleteEncryptedValue(
      legacy.reply_nonce,
      legacy.reply_ciphertext,
      legacy.reply_auth_tag
    );
    if (!hasReply && !hasNoEncryptedValue(
      legacy.reply_nonce,
      legacy.reply_ciphertext,
      legacy.reply_auth_tag
    )) {
      throw new Error('Legacy encrypted Relay reply is incomplete.');
    }

    const reply = hasReply
      ? this.relayCrypto.decryptJson(
          encryptedJson(
            legacy.key_version,
            legacy.reply_nonce,
            legacy.reply_ciphertext,
            legacy.reply_auth_tag
          ),
          legacyMessageContext(legacy.message_id, 'reply')
        )
      : undefined;
    const encryptedReply = hasReply
      ? this.relayCrypto.encryptJson(reply, messageContext(messageIdHmac, 'reply'))
      : undefined;
    const row: RelayMessageRow = {
      message_id_hmac: messageIdHmac,
      state: 'indeterminate',
      attempts: legacy.attempts,
      last_error_code: legacy.last_error_code as RelayErrorCode | null,
      key_version: RELAY_CRYPTO_KEY_VERSION,
      message_nonce: encryptedMessage.nonce,
      message_ciphertext: encryptedMessage.ciphertext,
      message_auth_tag: encryptedMessage.authTag,
      reply_nonce: encryptedReply?.nonce ?? null,
      reply_ciphertext: encryptedReply?.ciphertext ?? null,
      reply_auth_tag: encryptedReply?.authTag ?? null,
      received_at: legacy.received_at,
      updated_at: legacy.updated_at,
      lease_owner: null,
      lease_expires_at: null,
      metadata_mac: ''
    };
    row.metadata_mac = this.relayCrypto.metadataHmac(
      'relay-message',
      messageMetadataFields(row)
    );
    this.insertRelayMessageRow(row);
  }

  private migrateLegacyIdempotency(legacy: LegacyIdempotencyRow): void {
    if (!IDEMPOTENCY_STATES.includes(legacy.state)) {
      throw new Error('Legacy Factory idempotency metadata is invalid.');
    }

    this.relayCrypto.decryptJson(
      encryptedJson(
        legacy.key_version,
        legacy.request_nonce,
        legacy.request_ciphertext,
        legacy.request_auth_tag
      ),
      idempotencyContext(legacy.namespace, legacy.identifier_hmac, 'request')
    );
    const hasResult = hasCompleteEncryptedValue(
      legacy.result_nonce,
      legacy.result_ciphertext,
      legacy.result_auth_tag
    );
    if (!hasResult && !hasNoEncryptedValue(
      legacy.result_nonce,
      legacy.result_ciphertext,
      legacy.result_auth_tag
    )) {
      throw new Error('Legacy encrypted Factory result is incomplete.');
    }
    if (hasResult) {
      this.relayCrypto.decryptJson(
        encryptedJson(
          legacy.key_version,
          legacy.result_nonce,
          legacy.result_ciphertext,
          legacy.result_auth_tag
        ),
        idempotencyContext(legacy.namespace, legacy.identifier_hmac, 'result')
      );
    }

    const row: IdempotencyRow = {
      ...legacy,
      state: 'failed_unknown_external',
      response_nonce: null,
      response_ciphertext: null,
      response_auth_tag: null,
      lease_owner: null,
      lease_expires_at: null,
      updated_at: new Date().toISOString(),
      metadata_mac: ''
    };
    row.metadata_mac = this.relayCrypto.metadataHmac(
      'factory-idempotency',
      idempotencyMetadataFields(row)
    );
    this.insertIdempotencyRow(row);
  }

  private insertRelayMessageRow(row: RelayMessageRow): void {
    this.opDb.db
      .prepare(
        `INSERT INTO factory_relay_messages (
          message_id_hmac, state, attempts, last_error_code, key_version,
          message_nonce, message_ciphertext, message_auth_tag,
          reply_nonce, reply_ciphertext, reply_auth_tag,
          received_at, updated_at, lease_owner, lease_expires_at, metadata_mac
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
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
        row.updated_at,
        row.lease_owner,
        row.lease_expires_at,
        row.metadata_mac
      );
  }

  private insertIdempotencyRow(row: IdempotencyRow): void {
    this.opDb.db
      .prepare(
        `INSERT INTO factory_endpoint_idempotency (
          namespace, identifier_hmac, state, key_version,
          request_nonce, request_ciphertext, request_auth_tag,
          result_nonce, result_ciphertext, result_auth_tag,
          response_nonce, response_ciphertext, response_auth_tag,
          lease_owner, lease_expires_at, created_at, updated_at, metadata_mac
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.namespace,
        row.identifier_hmac,
        row.state,
        row.key_version,
        row.request_nonce,
        row.request_ciphertext,
        row.request_auth_tag,
        row.result_nonce,
        row.result_ciphertext,
        row.result_auth_tag,
        row.response_nonce,
        row.response_ciphertext,
        row.response_auth_tag,
        row.lease_owner,
        row.lease_expires_at,
        row.created_at,
        row.updated_at,
        row.metadata_mac
      );
  }

  private updateIdempotencyRow(row: IdempotencyRow): void {
    const result = this.opDb.db
      .prepare(
        `UPDATE factory_endpoint_idempotency
         SET state = ?, result_nonce = ?, result_ciphertext = ?, result_auth_tag = ?,
             response_nonce = ?, response_ciphertext = ?, response_auth_tag = ?,
             lease_owner = ?, lease_expires_at = ?, updated_at = ?, metadata_mac = ?
         WHERE namespace = ? AND identifier_hmac = ?`
      )
      .run(
        row.state,
        row.result_nonce,
        row.result_ciphertext,
        row.result_auth_tag,
        row.response_nonce,
        row.response_ciphertext,
        row.response_auth_tag,
        row.lease_owner,
        row.lease_expires_at,
        row.updated_at,
        row.metadata_mac,
        row.namespace,
        row.identifier_hmac
      );
    if (Number(result.changes ?? 0) !== 1) {
      throw new Error('Factory idempotency record changed during transition.');
    }
  }

  recordRelayMessage(messageId: string, envelope: unknown): boolean {
    if (!messageId.trim()) throw new Error('Relay message ID is required.');
    const messageIdHmac = this.relayCrypto.identifierHmac('relay_message', messageId);
    const encrypted = this.relayCrypto.encryptJson(
      { relayMessageId: messageId, envelope } satisfies RelayMessagePayload,
      messageContext(messageIdHmac, 'message')
    );
    const now = new Date().toISOString();
    const row: RelayMessageRow = {
      message_id_hmac: messageIdHmac,
      state: 'received',
      attempts: 0,
      last_error_code: null,
      key_version: encrypted.keyVersion,
      message_nonce: encrypted.nonce,
      message_ciphertext: encrypted.ciphertext,
      message_auth_tag: encrypted.authTag,
      reply_nonce: null,
      reply_ciphertext: null,
      reply_auth_tag: null,
      received_at: now,
      updated_at: now,
      lease_owner: null,
      lease_expires_at: null,
      metadata_mac: ''
    };
    row.metadata_mac = this.relayCrypto.metadataHmac(
      'relay-message',
      messageMetadataFields(row)
    );
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      this.verifyAllRelayMetadata();
      const result = this.opDb.db
        .prepare(
          `INSERT OR IGNORE INTO factory_relay_messages (
            message_id_hmac, state, attempts, last_error_code, key_version,
            message_nonce, message_ciphertext, message_auth_tag,
            reply_nonce, reply_ciphertext, reply_auth_tag,
            received_at, updated_at, lease_owner, lease_expires_at, metadata_mac
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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
          row.updated_at,
          row.lease_owner,
          row.lease_expires_at,
          row.metadata_mac
        );
      this.opDb.db.exec('COMMIT');
      return Number(result.changes ?? 0) === 1;
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  getRelayMessage(messageId: string): StoredRelayMessage | undefined {
    const messageIdHmac = this.relayCrypto.identifierHmac('relay_message', messageId);
    const rows = this.opDb.db
      .prepare('SELECT * FROM factory_relay_messages')
      .all() as unknown as RelayMessageRow[];
    for (const candidate of rows) this.verifyRelayMetadata(candidate);
    const row = rows.find((candidate) => candidate.message_id_hmac === messageIdHmac);
    if (!row) return undefined;
    const record = this.mapRelayMessageRow(row);
    if (record.messageId !== messageId) {
      throw new Error('Relay message identifier failed authentication.');
    }
    return record;
  }

  listRecoverableRelayMessages(): StoredRelayMessage[] {
    const rows = this.opDb.db
      .prepare('SELECT * FROM factory_relay_messages ORDER BY received_at ASC')
      .all() as unknown as RelayMessageRow[];
    return rows
      .map((row) => this.mapRelayMessageRow(row))
      .filter((row) => row.state !== 'replied' && row.state !== 'indeterminate');
  }

  listIndeterminateRelayMessages(): StoredRelayMessage[] {
    const rows = this.opDb.db
      .prepare('SELECT * FROM factory_relay_messages ORDER BY received_at ASC')
      .all() as unknown as RelayMessageRow[];
    return rows
      .map((row) => this.mapRelayMessageRow(row))
      .filter((row) => row.state === 'indeterminate');
  }

  private mapRelayMessageRow(row: RelayMessageRow): StoredRelayMessage {
    this.verifyRelayMetadata(row);

    const payload = this.relayCrypto.decryptJson(
      encryptedJson(
        row.key_version,
        row.message_nonce,
        row.message_ciphertext,
        row.message_auth_tag
      ),
      messageContext(row.message_id_hmac, 'message')
    );
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('relayMessageId' in payload) ||
      typeof payload.relayMessageId !== 'string' ||
      !('envelope' in payload)
    ) {
      throw new Error('Encrypted Relay message payload is invalid.');
    }
    if (
      !this.relayCrypto.verifyIdentifierHmac(
        'relay_message',
        payload.relayMessageId,
        row.message_id_hmac
      )
    ) {
      throw new Error('Relay message identifier failed authentication.');
    }

    const hasReply = hasCompleteEncryptedValue(
      row.reply_nonce,
      row.reply_ciphertext,
      row.reply_auth_tag
    );
    if (!hasReply && !hasNoEncryptedValue(row.reply_nonce, row.reply_ciphertext, row.reply_auth_tag)) {
      throw new Error('Encrypted Relay reply is incomplete.');
    }
    const reply = hasReply
      ? this.relayCrypto.decryptJson(
          encryptedJson(
            row.key_version,
            row.reply_nonce,
            row.reply_ciphertext,
            row.reply_auth_tag
          ),
          messageContext(row.message_id_hmac, 'reply')
        )
      : undefined;

    return {
      messageId: payload.relayMessageId,
      state: row.state,
      attempts: row.attempts,
      lastErrorCode: row.last_error_code,
      envelope: payload.envelope,
      ...(hasReply ? { reply } : {}),
      receivedAt: row.received_at,
      updatedAt: row.updated_at,
      leaseOwner: row.lease_owner,
      leaseExpiresAt: row.lease_expires_at
    };
  }

  private verifyRelayMetadata(row: RelayMessageRow): void {
    if (
      !this.relayCrypto.verifyMetadataHmac(
        'relay-message',
        messageMetadataFields(row),
        row.metadata_mac
      )
    ) {
      throw new Error('Relay recovery metadata failed authentication.');
    }
    if (!RELAY_MESSAGE_STATES.includes(row.state)) {
      throw new Error('Relay message state is invalid.');
    }
    if (
      (row.lease_owner === null) !== (row.lease_expires_at === null) ||
      (row.lease_owner !== null && !row.lease_owner.trim()) ||
      (row.lease_expires_at !== null && !Number.isFinite(Date.parse(row.lease_expires_at)))
    ) {
      throw new Error('Relay message lease metadata is invalid.');
    }
  }

  private verifyAllRelayMetadata(): void {
    const rows = this.opDb.db
      .prepare('SELECT * FROM factory_relay_messages')
      .all() as unknown as RelayMessageRow[];
    for (const row of rows) this.verifyRelayMetadata(row);
  }

  private updateRelayMessageRow(row: RelayMessageRow): void {
    const result = this.opDb.db
      .prepare(
        `UPDATE factory_relay_messages
         SET state = ?, attempts = ?, last_error_code = ?, reply_nonce = ?,
             reply_ciphertext = ?, reply_auth_tag = ?, updated_at = ?,
             lease_owner = ?, lease_expires_at = ?, metadata_mac = ?
         WHERE message_id_hmac = ?`
      )
      .run(
        row.state,
        row.attempts,
        row.last_error_code,
        row.reply_nonce,
        row.reply_ciphertext,
        row.reply_auth_tag,
        row.updated_at,
        row.lease_owner,
        row.lease_expires_at,
        row.metadata_mac,
        row.message_id_hmac
      );
    if (Number(result.changes ?? 0) !== 1) {
      throw new Error('Relay message record changed during transition.');
    }
  }

  claimRelayMessage(
    messageId: string,
    ownerId: string,
    leaseDurationMs: number
  ): RelayMessageClaimResult {
    if (!messageId.trim() || !ownerId.trim()) {
      throw new Error('Relay message and owner IDs are required.');
    }
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error('Relay message lease duration must be a positive integer.');
    }
    const messageIdHmac = this.relayCrypto.identifierHmac('relay_message', messageId);
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare('SELECT * FROM factory_relay_messages WHERE message_id_hmac = ?')
        .get(messageIdHmac) as RelayMessageRow | undefined;
      if (!row) throw new Error('Relay message record does not exist.');
      const current = this.mapRelayMessageRow(row);
      if (current.messageId !== messageId) {
        throw new Error('Relay message identifier failed authentication.');
      }
      const now = Date.now();
      const expiry = row.lease_expires_at === null ? 0 : Date.parse(row.lease_expires_at);

      if (row.state === 'processing') {
        if (expiry > now) {
          this.opDb.db.exec('COMMIT');
          return { status: 'busy', message: current };
        }
        const interrupted: RelayMessageRow = {
          ...row,
          state: 'indeterminate',
          last_error_code: 'operation_failed',
          updated_at: new Date(now).toISOString(),
          lease_owner: null,
          lease_expires_at: null,
          metadata_mac: ''
        };
        interrupted.metadata_mac = this.relayCrypto.metadataHmac(
          'relay-message',
          messageMetadataFields(interrupted)
        );
        this.updateRelayMessageRow(interrupted);
        this.opDb.db.exec('COMMIT');
        return { status: 'indeterminate', message: this.mapRelayMessageRow(interrupted) };
      }

      if (row.state === 'replied' || row.state === 'indeterminate') {
        this.opDb.db.exec('COMMIT');
        return { status: 'terminal', message: current };
      }
      if (row.lease_owner !== null && expiry > now && row.lease_owner !== ownerId) {
        this.opDb.db.exec('COMMIT');
        return { status: 'busy', message: current };
      }

      const claimed: RelayMessageRow = {
        ...row,
        lease_owner: ownerId,
        lease_expires_at: new Date(now + leaseDurationMs).toISOString(),
        updated_at: new Date(now).toISOString(),
        metadata_mac: ''
      };
      claimed.metadata_mac = this.relayCrypto.metadataHmac(
        'relay-message',
        messageMetadataFields(claimed)
      );
      this.updateRelayMessageRow(claimed);
      this.opDb.db.exec('COMMIT');
      return { status: 'claimed', message: this.mapRelayMessageRow(claimed) };
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  renewRelayMessageLease(
    messageId: string,
    ownerId: string,
    leaseDurationMs: number
  ): boolean {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error('Relay message lease duration must be a positive integer.');
    }
    const messageIdHmac = this.relayCrypto.identifierHmac('relay_message', messageId);
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare('SELECT * FROM factory_relay_messages WHERE message_id_hmac = ?')
        .get(messageIdHmac) as RelayMessageRow | undefined;
      if (!row) throw new Error('Relay message record does not exist.');
      const current = this.mapRelayMessageRow(row);
      const now = Date.now();
      if (
        current.messageId !== messageId ||
        row.state !== 'processing' ||
        row.lease_owner !== ownerId ||
        row.lease_expires_at === null ||
        Date.parse(row.lease_expires_at) <= now
      ) {
        this.opDb.db.exec('COMMIT');
        return false;
      }
      const renewed: RelayMessageRow = {
        ...row,
        lease_expires_at: new Date(now + leaseDurationMs).toISOString(),
        updated_at: new Date(now).toISOString(),
        metadata_mac: ''
      };
      renewed.metadata_mac = this.relayCrypto.metadataHmac(
        'relay-message',
        messageMetadataFields(renewed)
      );
      this.updateRelayMessageRow(renewed);
      this.opDb.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseRelayMessageLease(messageId: string, ownerId: string): boolean {
    const messageIdHmac = this.relayCrypto.identifierHmac('relay_message', messageId);
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare('SELECT * FROM factory_relay_messages WHERE message_id_hmac = ?')
        .get(messageIdHmac) as RelayMessageRow | undefined;
      if (!row) throw new Error('Relay message record does not exist.');
      const current = this.mapRelayMessageRow(row);
      if (
        current.messageId !== messageId ||
        row.lease_owner !== ownerId ||
        row.lease_expires_at === null ||
        Date.parse(row.lease_expires_at) <= Date.now() ||
        row.state === 'processing' ||
        row.state === 'replied' ||
        row.state === 'indeterminate'
      ) {
        this.opDb.db.exec('COMMIT');
        return false;
      }
      const released: RelayMessageRow = {
        ...row,
        lease_owner: null,
        lease_expires_at: null,
        updated_at: new Date().toISOString(),
        metadata_mac: ''
      };
      released.metadata_mac = this.relayCrypto.metadataHmac(
        'relay-message',
        messageMetadataFields(released)
      );
      this.updateRelayMessageRow(released);
      this.opDb.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  transitionRelayMessage(
    messageId: string,
    ownerId: string,
    transition: RelayMessageTransition,
    errorCode?: RelayErrorCode
  ): void {
    const messageIdHmac = this.relayCrypto.identifierHmac('relay_message', messageId);
    const hasReply = 'reply' in transition;
    const encryptedReply =
      transition.state === 'reply_pending' || hasReply
        ? this.relayCrypto.encryptJson(
            hasReply ? transition.reply : undefined,
            messageContext(messageIdHmac, 'reply')
          )
        : undefined;

    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare('SELECT * FROM factory_relay_messages WHERE message_id_hmac = ?')
        .get(messageIdHmac) as RelayMessageRow | undefined;
      if (!row) throw new Error('Relay message record does not exist.');
      const current = this.mapRelayMessageRow(row);
      if (current.messageId !== messageId) {
        throw new Error('Relay message identifier failed authentication.');
      }
      if (
        row.lease_owner !== ownerId ||
        row.lease_expires_at === null ||
        Date.parse(row.lease_expires_at) <= Date.now()
      ) {
        throw new RelayMessageLeaseError();
      }
      if (!ALLOWED_MESSAGE_TRANSITIONS[current.state].includes(transition.state)) {
        throw new Error('Relay message state transition is not allowed.');
      }
      if (transition.state === 'reply_pending' && !encryptedReply) {
        throw new Error('A durable reply is required before reply_pending.');
      }

      const next: RelayMessageRow = {
        ...row,
        state: transition.state,
        attempts: row.attempts + (transition.incrementAttempts ? 1 : 0),
        last_error_code: errorCode ?? null,
        ...(encryptedReply
          ? {
              reply_nonce: encryptedReply.nonce,
              reply_ciphertext: encryptedReply.ciphertext,
              reply_auth_tag: encryptedReply.authTag
            }
          : {}),
        ...(transition.state === 'replied' || transition.state === 'indeterminate'
          ? { lease_owner: null, lease_expires_at: null }
          : {}),
        updated_at: new Date().toISOString(),
        metadata_mac: ''
      };
      next.metadata_mac = this.relayCrypto.metadataHmac(
        'relay-message',
        messageMetadataFields(next)
      );

      this.updateRelayMessageRow(next);
      this.opDb.db.exec('COMMIT');
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  claimIdempotency(
    namespace: FactoryEndpointIdempotencyNamespace,
    identifier: string,
    request: unknown
  ): { created: boolean; record: StoredIdempotencyRecord } {
    if (isOperatorIdempotencyNamespace(namespace)) {
      throw new Error('Operator idempotency requires an ownership claim.');
    }
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const canonicalRequest = canonicalJson(request);
    const now = new Date().toISOString();

    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const allRecords = this.opDb.db
        .prepare('SELECT * FROM factory_endpoint_idempotency')
        .all() as unknown as IdempotencyRow[];
      for (const row of allRecords) this.verifyIdempotencyMetadata(row);
      const existing = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (existing) {
        const record = this.mapIdempotencyRow(existing);
        if (canonicalJson(record.request) !== canonicalRequest) {
          throw new FactoryIdempotencyConflictError();
        }
        this.opDb.db.exec('COMMIT');
        return { created: false, record };
      }

      const encryptedRequest = this.relayCrypto.encryptJson(
        request,
        idempotencyContext(namespace, identifierHmac, 'request')
      );
      const row: IdempotencyRow = {
        namespace,
        identifier_hmac: identifierHmac,
        state: 'processing',
        key_version: encryptedRequest.keyVersion,
        request_nonce: encryptedRequest.nonce,
        request_ciphertext: encryptedRequest.ciphertext,
        request_auth_tag: encryptedRequest.authTag,
        result_nonce: null,
        result_ciphertext: null,
        result_auth_tag: null,
        response_nonce: null,
        response_ciphertext: null,
        response_auth_tag: null,
        lease_owner: null,
        lease_expires_at: null,
        created_at: now,
        updated_at: now,
        metadata_mac: ''
      };
      row.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(row)
      );
      this.insertIdempotencyRow(row);
      this.opDb.db.exec('COMMIT');
      return {
        created: true,
        record: {
          namespace,
          state: 'processing',
          request,
          createdAt: now,
          updatedAt: now
        }
      };
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  claimOperatorIdempotency(
    namespace: OperatorIdempotencyNamespace,
    identifier: string,
    request: unknown,
    leaseDurationMs: number
  ): OperatorIdempotencyClaim {
    if (!identifier.trim()) throw new Error('Operator idempotency identifier is required.');
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error('Operator idempotency lease duration must be a positive integer.');
    }
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const canonicalRequest = canonicalJson(request);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const ownerId = randomUUID();
    const leaseExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();

    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.opDb.db
        .prepare('SELECT * FROM factory_endpoint_idempotency')
        .all() as unknown as IdempotencyRow[];
      for (const row of rows) this.verifyIdempotencyMetadata(row);
      const existing = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (existing) {
        const record = this.mapIdempotencyRow(existing);
        if (canonicalJson(record.request) !== canonicalRequest) {
          throw new OperatorIdempotencyConflictError();
        }
        if (record.state === 'completed') {
          if (!Object.hasOwn(record, 'response')) {
            throw new Error('Completed Operator idempotency record has no response.');
          }
          this.opDb.db.exec('COMMIT');
          return { status: 'completed', response: record.response };
        }
        if (
          record.state === 'indeterminate' ||
          record.state === 'failed_unknown_external' ||
          record.state === 'failed_retryable'
        ) {
          this.opDb.db.exec('COMMIT');
          return { status: 'indeterminate' };
        }

        const expiresAt =
          existing.lease_expires_at === null
            ? Number.NaN
            : Date.parse(existing.lease_expires_at);
        if (existing.lease_owner !== null && expiresAt > nowMs) {
          this.opDb.db.exec('COMMIT');
          return { status: 'in_progress', leaseExpiresAt: existing.lease_expires_at! };
        }

        const interrupted: IdempotencyRow = {
          ...existing,
          state: 'indeterminate',
          lease_owner: null,
          lease_expires_at: null,
          updated_at: now,
          metadata_mac: ''
        };
        interrupted.metadata_mac = this.relayCrypto.metadataHmac(
          'factory-idempotency',
          idempotencyMetadataFields(interrupted)
        );
        this.updateIdempotencyRow(interrupted);
        this.opDb.db.exec('COMMIT');
        return { status: 'indeterminate' };
      }

      const encryptedRequest = this.relayCrypto.encryptJson(
        request,
        idempotencyContext(namespace, identifierHmac, 'request')
      );
      const row: IdempotencyRow = {
        namespace,
        identifier_hmac: identifierHmac,
        state: 'processing',
        key_version: encryptedRequest.keyVersion,
        request_nonce: encryptedRequest.nonce,
        request_ciphertext: encryptedRequest.ciphertext,
        request_auth_tag: encryptedRequest.authTag,
        result_nonce: null,
        result_ciphertext: null,
        result_auth_tag: null,
        response_nonce: null,
        response_ciphertext: null,
        response_auth_tag: null,
        lease_owner: ownerId,
        lease_expires_at: leaseExpiresAt,
        created_at: now,
        updated_at: now,
        metadata_mac: ''
      };
      row.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(row)
      );
      this.insertIdempotencyRow(row);
      this.opDb.db.exec('COMMIT');
      return { status: 'claimed', ownerId, leaseExpiresAt };
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  renewOperatorIdempotencyLease(
    namespace: OperatorIdempotencyNamespace,
    identifier: string,
    ownerId: string,
    leaseDurationMs: number
  ): boolean {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error('Operator idempotency lease duration must be a positive integer.');
    }
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const nowMs = Date.now();
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (!row) throw new Error('Operator idempotency record does not exist.');
      this.mapIdempotencyRow(row);
      if (
        row.state !== 'processing' ||
        row.lease_owner !== ownerId ||
        row.lease_expires_at === null ||
        Date.parse(row.lease_expires_at) <= nowMs
      ) {
        this.opDb.db.exec('COMMIT');
        return false;
      }
      const renewed: IdempotencyRow = {
        ...row,
        lease_expires_at: new Date(nowMs + leaseDurationMs).toISOString(),
        updated_at: new Date(nowMs).toISOString(),
        metadata_mac: ''
      };
      renewed.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(renewed)
      );
      this.updateIdempotencyRow(renewed);
      this.opDb.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateOperatorIdempotencyProgress(
    namespace: OperatorIdempotencyNamespace,
    identifier: string,
    ownerId: string,
    progress: unknown
  ): void {
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const encryptedProgress = this.relayCrypto.encryptJson(
      progress,
      idempotencyContext(namespace, identifierHmac, 'result')
    );
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (!row) throw new Error('Operator idempotency record does not exist.');
      this.mapIdempotencyRow(row);
      if (
        row.state !== 'processing' ||
        row.lease_owner !== ownerId ||
        row.lease_expires_at === null ||
        Date.parse(row.lease_expires_at) <= Date.now()
      ) {
        throw new OperatorIdempotencyLeaseError();
      }
      const updated: IdempotencyRow = {
        ...row,
        result_nonce: encryptedProgress.nonce,
        result_ciphertext: encryptedProgress.ciphertext,
        result_auth_tag: encryptedProgress.authTag,
        updated_at: new Date().toISOString(),
        metadata_mac: ''
      };
      updated.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(updated)
      );
      this.updateIdempotencyRow(updated);
      this.opDb.db.exec('COMMIT');
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  completeOperatorIdempotency(
    namespace: OperatorIdempotencyNamespace,
    identifier: string,
    ownerId: string,
    response: unknown
  ): void {
    if (response === undefined) {
      throw new Error('Operator idempotency completion requires a response.');
    }
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const encryptedResponse = this.relayCrypto.encryptJson(
      response,
      idempotencyContext(namespace, identifierHmac, 'response')
    );
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (!row) throw new Error('Operator idempotency record does not exist.');
      this.mapIdempotencyRow(row);
      if (
        row.state !== 'processing' ||
        row.lease_owner !== ownerId ||
        row.lease_expires_at === null ||
        Date.parse(row.lease_expires_at) <= Date.now()
      ) {
        throw new OperatorIdempotencyLeaseError();
      }
      if (!hasNoEncryptedValue(row.response_nonce, row.response_ciphertext, row.response_auth_tag)) {
        throw new Error('Operator first response is already immutable.');
      }
      const completed: IdempotencyRow = {
        ...row,
        state: 'completed',
        response_nonce: encryptedResponse.nonce,
        response_ciphertext: encryptedResponse.ciphertext,
        response_auth_tag: encryptedResponse.authTag,
        lease_owner: null,
        lease_expires_at: null,
        updated_at: new Date().toISOString(),
        metadata_mac: ''
      };
      completed.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(completed)
      );
      this.updateIdempotencyRow(completed);
      this.opDb.db.exec('COMMIT');
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  markOperatorIdempotencyIndeterminate(
    namespace: OperatorIdempotencyNamespace,
    identifier: string,
    ownerId: string
  ): void {
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (!row) throw new Error('Operator idempotency record does not exist.');
      this.mapIdempotencyRow(row);
      if (
        row.state !== 'processing' ||
        row.lease_owner !== ownerId ||
        row.lease_expires_at === null ||
        Date.parse(row.lease_expires_at) <= Date.now()
      ) {
        throw new OperatorIdempotencyLeaseError();
      }
      const indeterminate: IdempotencyRow = {
        ...row,
        state: 'indeterminate',
        lease_owner: null,
        lease_expires_at: null,
        updated_at: new Date().toISOString(),
        metadata_mac: ''
      };
      indeterminate.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(indeterminate)
      );
      this.updateIdempotencyRow(indeterminate);
      this.opDb.db.exec('COMMIT');
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  getIdempotencyRecord(
    namespace: FactoryEndpointIdempotencyNamespace,
    identifier: string
  ): StoredIdempotencyRecord | undefined {
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const rows = this.opDb.db
      .prepare('SELECT * FROM factory_endpoint_idempotency')
      .all() as unknown as IdempotencyRow[];
    for (const candidate of rows) this.verifyIdempotencyMetadata(candidate);
    const row = rows.find(
      (candidate) =>
        candidate.namespace === namespace &&
        candidate.identifier_hmac === identifierHmac
    );
    return row ? this.mapIdempotencyRow(row) : undefined;
  }

  getAcceptedOperatorRuns(): Array<{
    runId: string;
    request: unknown;
    updatedAt: string;
  }> {
    const rows = this.opDb.db
      .prepare(
        `SELECT * FROM factory_endpoint_idempotency
         WHERE namespace = 'operator_run_id'
         ORDER BY updated_at DESC`
      )
      .all() as unknown as IdempotencyRow[];
    const accepted: Array<{ runId: string; request: unknown; updatedAt: string }> = [];
    for (const row of rows) {
      this.verifyIdempotencyMetadata(row);
      const record = this.mapIdempotencyRow(row);
      if (
        row.state !== 'completed' ||
        typeof record.response !== 'object' ||
        record.response === null ||
        !('accepted' in record.response) ||
        record.response.accepted !== true ||
        typeof record.request !== 'object' ||
        record.request === null ||
        !('run_id' in record.request) ||
        typeof record.request.run_id !== 'string'
      ) {
        continue;
      }
      accepted.push({
        runId: record.request.run_id,
        request: record.request,
        updatedAt: record.updatedAt
      });
    }
    return accepted;
  }

  hasOperatorStopIntent(): boolean {
    const rows = this.opDb.db
      .prepare(
        `SELECT * FROM factory_endpoint_idempotency
         WHERE namespace = 'operator_stop_id'`
      )
      .all() as unknown as IdempotencyRow[];
    for (const row of rows) this.verifyIdempotencyMetadata(row);
    return rows.length > 0;
  }

  getOperatorRuntimeState(): 'working' | 'idle' | 'restarting' {
    const rows = this.opDb.db
      .prepare(
        `SELECT * FROM factory_endpoint_idempotency
         WHERE namespace IN ('operator_run_id', 'operator_event_id', 'operator_stop_id')`
      )
      .all() as unknown as IdempotencyRow[];
    const now = Date.now();
    let interrupted = false;
    for (const row of rows) {
      this.verifyIdempotencyMetadata(row);
      if (
        row.state === 'indeterminate' ||
        row.state === 'failed_unknown_external' ||
        row.state === 'failed_retryable'
      ) {
        interrupted = true;
      } else if (row.state === 'processing') {
        if (row.lease_expires_at === null || Date.parse(row.lease_expires_at) <= now) {
          interrupted = true;
        } else {
          return 'working';
        }
      } else if (row.namespace === 'operator_run_id' && row.state === 'completed') {
        const record = this.mapIdempotencyRow(row);
        if (
          typeof record.response === 'object' &&
          record.response !== null &&
          'accepted' in record.response &&
          record.response.accepted === true
        ) {
          interrupted = true;
        }
      }
    }
    return interrupted ? 'restarting' : 'idle';
  }

  updateIdempotencyResult(
    namespace: FactoryEndpointIdempotencyNamespace,
    identifier: string,
    result: unknown
  ): void {
    if (isOperatorIdempotencyNamespace(namespace)) {
      throw new Error('Operator progress updates require the current lease owner.');
    }
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const encryptedResult = this.relayCrypto.encryptJson(
      result,
      idempotencyContext(namespace, identifierHmac, 'result')
    );

    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (!current) throw new Error('Factory idempotency record does not exist.');
      this.mapIdempotencyRow(current);
      if (current.state !== 'processing') {
        throw new Error('Factory idempotency record is not in processing state.');
      }

      const next: IdempotencyRow = {
        ...current,
        result_nonce: encryptedResult.nonce,
        result_ciphertext: encryptedResult.ciphertext,
        result_auth_tag: encryptedResult.authTag,
        updated_at: new Date().toISOString(),
        metadata_mac: ''
      };
      next.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(next)
      );
      const update = this.opDb.db
        .prepare(
          `UPDATE factory_endpoint_idempotency
           SET result_nonce = ?, result_ciphertext = ?, result_auth_tag = ?,
               updated_at = ?, metadata_mac = ?
           WHERE namespace = ? AND identifier_hmac = ? AND state = 'processing'`
        )
        .run(
          next.result_nonce,
          next.result_ciphertext,
          next.result_auth_tag,
          next.updated_at,
          next.metadata_mac,
          namespace,
          identifierHmac
        );
      if (Number(update.changes ?? 0) !== 1) {
        throw new Error('Factory idempotency record changed during progress update.');
      }
      this.opDb.db.exec('COMMIT');
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  finalizeIdempotency(
    namespace: FactoryEndpointIdempotencyNamespace,
    identifier: string,
    state: Exclude<FactoryEndpointIdempotencyState, 'processing'>,
    result?: unknown
  ): void {
    if (isOperatorIdempotencyNamespace(namespace)) {
      throw new Error('Operator finalization requires the current lease owner.');
    }
    const identifierHmac = this.relayCrypto.identifierHmac(namespace, identifier);
    const encryptedResult =
      result === undefined
        ? undefined
        : this.relayCrypto.encryptJson(
            result,
            idempotencyContext(namespace, identifierHmac, 'result')
          );

    this.opDb.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.opDb.db
        .prepare(
          `SELECT * FROM factory_endpoint_idempotency
           WHERE namespace = ? AND identifier_hmac = ?`
        )
        .get(namespace, identifierHmac) as IdempotencyRow | undefined;
      if (!current) throw new Error('Factory idempotency record does not exist.');
      this.mapIdempotencyRow(current);
      if (current.state !== 'processing') {
        throw new Error('Factory idempotency record is not in processing state.');
      }

      const next: IdempotencyRow = {
        ...current,
        state,
        ...(encryptedResult
          ? {
              result_nonce: encryptedResult.nonce,
              result_ciphertext: encryptedResult.ciphertext,
              result_auth_tag: encryptedResult.authTag
            }
          : {}),
        updated_at: new Date().toISOString(),
        metadata_mac: ''
      };
      next.metadata_mac = this.relayCrypto.metadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(next)
      );
      const update = this.opDb.db
        .prepare(
          `UPDATE factory_endpoint_idempotency
           SET state = ?, result_nonce = ?, result_ciphertext = ?,
               result_auth_tag = ?, updated_at = ?, metadata_mac = ?
           WHERE namespace = ? AND identifier_hmac = ? AND state = 'processing'`
        )
        .run(
          next.state,
          next.result_nonce,
          next.result_ciphertext,
          next.result_auth_tag,
          next.updated_at,
          next.metadata_mac,
          namespace,
          identifierHmac
        );
      if (Number(update.changes ?? 0) !== 1) {
        throw new Error('Factory idempotency record changed during finalization.');
      }
      this.opDb.db.exec('COMMIT');
    } catch (error) {
      this.opDb.db.exec('ROLLBACK');
      throw error;
    }
  }

  private mapIdempotencyRow(row: IdempotencyRow): StoredIdempotencyRecord {
    this.verifyIdempotencyMetadata(row);
    const request = this.relayCrypto.decryptJson(
      encryptedJson(
        row.key_version,
        row.request_nonce,
        row.request_ciphertext,
        row.request_auth_tag
      ),
      idempotencyContext(row.namespace, row.identifier_hmac, 'request')
    );
    const hasResult = hasCompleteEncryptedValue(
      row.result_nonce,
      row.result_ciphertext,
      row.result_auth_tag
    );
    if (!hasResult && !hasNoEncryptedValue(row.result_nonce, row.result_ciphertext, row.result_auth_tag)) {
      throw new Error('Encrypted Factory result is incomplete.');
    }
    const result = hasResult
      ? this.relayCrypto.decryptJson(
          encryptedJson(
            row.key_version,
            row.result_nonce,
            row.result_ciphertext,
            row.result_auth_tag
          ),
          idempotencyContext(row.namespace, row.identifier_hmac, 'result')
        )
      : undefined;
    const hasResponse = hasCompleteEncryptedValue(
      row.response_nonce,
      row.response_ciphertext,
      row.response_auth_tag
    );
    if (
      !hasResponse &&
      !hasNoEncryptedValue(row.response_nonce, row.response_ciphertext, row.response_auth_tag)
    ) {
      throw new Error('Encrypted Operator response is incomplete.');
    }
    const response = hasResponse
      ? this.relayCrypto.decryptJson(
          encryptedJson(
            row.key_version,
            row.response_nonce,
            row.response_ciphertext,
            row.response_auth_tag
          ),
          idempotencyContext(row.namespace, row.identifier_hmac, 'response')
        )
      : undefined;

    return {
      namespace: row.namespace,
      state: row.state,
      request,
      ...(hasResult ? { result } : {}),
      ...(hasResponse ? { response } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private verifyIdempotencyMetadata(row: IdempotencyRow): void {
    if (
      !this.relayCrypto.verifyMetadataHmac(
        'factory-idempotency',
        idempotencyMetadataFields(row),
        row.metadata_mac
      )
    ) {
      throw new Error('Factory idempotency metadata failed authentication.');
    }
    if (!IDEMPOTENCY_STATES.includes(row.state)) {
      throw new Error('Factory idempotency state is invalid.');
    }
    const hasResponse = hasCompleteEncryptedValue(
      row.response_nonce,
      row.response_ciphertext,
      row.response_auth_tag
    );
    if (
      !hasResponse &&
      !hasNoEncryptedValue(row.response_nonce, row.response_ciphertext, row.response_auth_tag)
    ) {
      throw new Error('Encrypted Operator response is incomplete.');
    }
    if (
      (row.lease_owner === null) !== (row.lease_expires_at === null) ||
      (row.lease_owner !== null && !row.lease_owner.trim()) ||
      (row.lease_expires_at !== null && !Number.isFinite(Date.parse(row.lease_expires_at)))
    ) {
      throw new Error('Factory idempotency lease metadata is invalid.');
    }
    if (isOperatorIdempotencyNamespace(row.namespace)) {
      if (
        (row.state === 'processing' && row.lease_owner === null) ||
        (row.state !== 'processing' && row.lease_owner !== null) ||
        (row.state === 'completed' && !hasResponse) ||
        (row.state !== 'completed' && hasResponse)
      ) {
        throw new Error('Operator idempotency state is inconsistent.');
      }
    }
  }
}
