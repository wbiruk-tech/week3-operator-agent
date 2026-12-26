import { randomUUID } from 'node:crypto';
import {
  RelayClientError,
  RelayLogEvent,
  RelayOperations,
  RelayReply,
  RelayInboxDiagnostics,
  RelayToolResult
} from './relay_client';
import { summarizeRelayInboxResult } from './relay_client';
import {
  FactoryEndpointStore,
  RelayMessageLeaseError,
  StoredRelayMessage
} from '../persistence/factory_endpoint_store';

export type RelayMessageHandler = (
  message: unknown,
  signal: AbortSignal
) => Promise<RelayReply>;

export type RelayWorkerLogEvent =
  | RelayLogEvent
  | 'message_received'
  | 'message_recovered'
  | 'duplicate_message'
  | 'processing_interrupted'
  | 'message_processing_failed'
  | 'malformed_inbox_response'
  | 'unparsed_inbox_response'
  | 'message_lease_busy'
  | 'message_lease_lost'
  | 'retry_scheduled'
  | 'retries_exhausted'
  | 'permanent_failure'
  | 'stopped';

export type RelayWorkerLogger = (
  event: RelayWorkerLogEvent,
  inboxDiagnostics?: RelayInboxDiagnostics
) => void;

export interface RelayWorkerOptions {
  pollWaitSeconds?: number;
  initialBackoffMs?: number;
  maximumBackoffMs?: number;
  maximumConsecutiveRetries?: number;
  leaseDurationMs?: number;
  requestTimeoutMs?: number;
  handlerTimeoutMs?: number;
  shutdownGraceMs?: number;
}

type RelayRetrySleeper = (delayMs: number, signal: AbortSignal) => Promise<void>;

interface RelayInboxMessage {
  messageId: string;
  envelope: unknown;
}

const SAFE_LOG_MESSAGES: Record<RelayWorkerLogEvent, string> = {
  connected: 'Relay connection established.',
  previous_session_close_failed: 'Previous Relay session could not be closed.',
  connection_failed: 'Relay connection attempt failed.',
  disconnect_failed: 'Relay disconnect failed.',
  poll_failed: 'Relay poll failed.',
  ack_failed: 'Relay acknowledgement failed.',
  reply_failed: 'Relay reply failed.',
  message_received: 'Relay message durably received.',
  message_recovered: 'Recovering a durable Relay message.',
  duplicate_message: 'Duplicate Relay message observed.',
  processing_interrupted: 'Interrupted Relay processing marked indeterminate.',
  message_processing_failed: 'Relay message processing stopped safely.',
  malformed_inbox_response: 'Relay returned an unusable inbox response; it was not acknowledged.',
  unparsed_inbox_response: 'Relay inbox structure was not parsed; no message was processed.',
  message_lease_busy: 'Relay message is owned by another worker.',
  message_lease_lost: 'Relay message ownership was lost.',
  retry_scheduled: 'Retrying a transient Relay failure.',
  retries_exhausted: 'Relay retries exhausted; pending state was preserved.',
  permanent_failure: 'A permanent Relay configuration or protocol failure stopped the worker.',
  stopped: 'Relay worker stopped.'
};

function consoleLogger(
  event: RelayWorkerLogEvent,
  inboxDiagnostics?: RelayInboxDiagnostics
): void {
  console.info(
    `[Relay] ${SAFE_LOG_MESSAGES[event]}`,
    ...(inboxDiagnostics ? [JSON.stringify(inboxDiagnostics)] : [])
  );
}

function parseInboxMessage(
  result: RelayToolResult
): RelayInboxMessage | null | undefined {
  const structuredContent =
    typeof result.structuredContent === 'object' &&
    result.structuredContent !== null &&
    !Array.isArray(result.structuredContent)
      ? result.structuredContent
      : undefined;
  const hasStructuredItem =
    structuredContent !== undefined && Object.hasOwn(structuredContent, 'item');
  const structuredItem =
    structuredContent && hasStructuredItem ? structuredContent.item : undefined;
  const structuredItemIsNull = hasStructuredItem && structuredItem === null;

  if (!Array.isArray(result.content)) {
    return result.content === undefined && structuredItemIsNull ? null : undefined;
  }
  const textPart = result.content.find(
    (part): part is { type: 'text'; text: string } =>
      typeof part === 'object' &&
      part !== null &&
      'type' in part &&
      part.type === 'text' &&
      'text' in part &&
      typeof part.text === 'string'
  );
  if (!textPart) {
    return result.content.length === 0 && structuredItemIsNull ? null : undefined;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(textPart.text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof decoded !== 'object' || decoded === null || !('item' in decoded)) {
    return undefined;
  }
  const item = decoded.item;
  if (item === null) {
    return hasStructuredItem && !structuredItemIsNull ? undefined : null;
  }
  if (structuredItemIsNull) return undefined;
  if (
    typeof item !== 'object' ||
    Array.isArray(item) ||
    !('message_id' in item) ||
    typeof item.message_id !== 'string' ||
    !item.message_id.trim()
  ) {
    return undefined;
  }
  return { messageId: item.message_id, envelope: item };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])])
  );
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

function storedReply(value: unknown): RelayReply {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Persisted Relay reply is invalid.');
  }
  if ('output' in value && !('error' in value)) return { output: value.output };
  if ('error' in value && !('output' in value)) return { error: value.error };
  throw new Error('Persisted Relay reply is invalid.');
}

function recoveredStoredReply(value: unknown): RelayReply {
  const reply = storedReply(value);
  if (!('error' in reply)) return reply;

  const error = reply.error;
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    throw new Error('Persisted Relay reply is invalid.');
  }

  const candidateCode = 'code' in error ? error.code : undefined;
  const code =
    typeof candidateCode === 'string' && candidateCode.trim()
      ? candidateCode
      : 'operator_error';
  return { error: { code } };
}

function isRelayClientError(error: unknown): error is RelayClientError {
  return error instanceof RelayClientError;
}

export class RelayWorkerError extends Error {
  constructor(
    readonly code:
      | 'processing_indeterminate'
      | 'storage_or_protocol_failure'
      | 'retries_exhausted'
      | 'permanent_relay_failure'
      | 'malformed_inbox_response'
  ) {
    super(`Relay worker stopped (${code}).`);
    this.name = 'RelayWorkerError';
  }
}

export class RelayWorker {
  private readonly ownerId = randomUUID();
  private readonly pollWaitSeconds: number;
  private readonly initialBackoffMs: number;
  private readonly maximumBackoffMs: number;
  private readonly maximumConsecutiveRetries: number;
  private readonly leaseDurationMs: number;
  private readonly requestTimeoutMs: number;
  private readonly handlerTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private inboxDiagnosticLogCount = 0;
  private stopRequested = false;
  private stopWake?: () => void;
  private runTask?: Promise<void>;
  private activeLeaseMessageId?: string;
  private activePollAbortController?: AbortController;
  private activeHandlerAbortController?: AbortController;
  private shutdownAbortTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly client: RelayOperations,
    private readonly store: FactoryEndpointStore,
    private readonly handler: RelayMessageHandler,
    private readonly logger: RelayWorkerLogger = consoleLogger,
    options: RelayWorkerOptions = {},
    private readonly retrySleeper: RelayRetrySleeper = (delayMs, signal) =>
      new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        const finish = (): void => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        timer = setTimeout(finish, delayMs);
        signal.addEventListener('abort', finish, { once: true });
        if (signal.aborted) finish();
      })
  ) {
    this.pollWaitSeconds = options.pollWaitSeconds ?? 20;
    this.initialBackoffMs = options.initialBackoffMs ?? 2_000;
    this.maximumBackoffMs = options.maximumBackoffMs ?? 30_000;
    this.maximumConsecutiveRetries = options.maximumConsecutiveRetries ?? 5;
    this.leaseDurationMs = options.leaseDurationMs ?? 60_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.handlerTimeoutMs = options.handlerTimeoutMs ?? 60_000;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 10_000;
    if (
      !Number.isFinite(this.pollWaitSeconds) ||
      !Number.isSafeInteger(this.initialBackoffMs) ||
      !Number.isSafeInteger(this.maximumBackoffMs) ||
      !Number.isSafeInteger(this.maximumConsecutiveRetries) ||
      !Number.isSafeInteger(this.leaseDurationMs) ||
      !Number.isSafeInteger(this.requestTimeoutMs) ||
      !Number.isSafeInteger(this.handlerTimeoutMs) ||
      !Number.isSafeInteger(this.shutdownGraceMs) ||
      this.initialBackoffMs <= 0 ||
      this.maximumBackoffMs < this.initialBackoffMs ||
      this.maximumConsecutiveRetries < 0 ||
      this.leaseDurationMs <= this.requestTimeoutMs ||
      this.requestTimeoutMs <= 0 ||
      this.handlerTimeoutMs <= 0 ||
      this.shutdownGraceMs <= 0
    ) {
      throw new Error('Relay worker timing options are invalid.');
    }
  }

  run(): Promise<void> {
    if (this.runTask) throw new Error('Relay worker is already running.');
    this.stopRequested = false;
    this.runTask = this.runLoop();
    return this.runTask;
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.activePollAbortController?.abort();
    this.stopWake?.();
    if (this.activeHandlerAbortController && !this.shutdownAbortTimer) {
      this.shutdownAbortTimer = setTimeout(
        () => this.activeHandlerAbortController?.abort(),
        this.shutdownGraceMs
      );
    }
    await this.runTask;
  }

  private async runLoop(): Promise<void> {
    let backoffMs = this.initialBackoffMs;
    let consecutiveRetries = 0;
    try {
      while (!this.stopRequested) {
        try {
          await this.client.connect();
          await this.recoverPendingMessages();
          if (this.stopRequested) break;

          const pollController = new AbortController();
          this.activePollAbortController = pollController;
          let response: RelayToolResult;
          try {
            response = await this.client.endpoint_inbox_next(this.pollWaitSeconds, {
              signal: pollController.signal,
              timeoutMs: this.requestTimeoutMs
            });
          } finally {
            if (this.activePollAbortController === pollController) {
              this.activePollAbortController = undefined;
            }
          }

          const incoming = parseInboxMessage(response);
          if (
            incoming === undefined &&
            Object.hasOwn(response, 'structuredContent') &&
            !response.content?.length
          ) {
            this.logInboxDiagnostic('unparsed_inbox_response', response);
          }
          if (response.content?.length && incoming === undefined) {
            this.logInboxDiagnostic('malformed_inbox_response', response);
            throw new RelayWorkerError('malformed_inbox_response');
          }
          if (incoming) {
            this.acceptIncomingMessage(incoming);
            this.logger('message_received');
            await this.claimAndResume(incoming.messageId, true);
          }
          consecutiveRetries = 0;
          backoffMs = this.initialBackoffMs;
        } catch (error) {
          if (!isRelayClientError(error)) throw error;
          if (this.stopRequested) {
            this.releaseOwnedPendingMessage();
            break;
          }
          if (error.kind === 'permanent') {
            this.releaseOwnedPendingMessage();
            this.logger('permanent_failure');
            throw new RelayWorkerError('permanent_relay_failure');
          }

          consecutiveRetries += 1;
          if (consecutiveRetries > this.maximumConsecutiveRetries) {
            this.releaseOwnedPendingMessage();
            this.logger('retries_exhausted');
            throw new RelayWorkerError('retries_exhausted');
          }
          this.logger('retry_scheduled');
          try {
            await this.client.reconnect();
          } catch (reconnectError) {
            if (!isRelayClientError(reconnectError)) throw reconnectError;
            if (reconnectError.kind === 'permanent') {
              this.releaseOwnedPendingMessage();
              this.logger('permanent_failure');
              throw new RelayWorkerError('permanent_relay_failure');
            }
          }
          await this.waitForRetry(backoffMs);
          backoffMs = Math.min(backoffMs * 2, this.maximumBackoffMs);
        }
      }
    } finally {
      this.activePollAbortController?.abort();
      if (this.activeHandlerAbortController && !this.shutdownAbortTimer) {
        this.activeHandlerAbortController.abort();
      }
      try {
        await this.client.disconnect();
      } catch (error) {
        if (!isRelayClientError(error)) throw error;
      }
      this.logger('stopped');
    }
  }

  private logInboxDiagnostic(
    event: 'malformed_inbox_response' | 'unparsed_inbox_response',
    result: RelayToolResult
  ): void {
    if (this.inboxDiagnosticLogCount >= 3) return;
    this.inboxDiagnosticLogCount++;
    this.logger(event, summarizeRelayInboxResult(result));
  }

  private acceptIncomingMessage(incoming: RelayInboxMessage): void {
    const inserted = this.store.recordRelayMessage(incoming.messageId, incoming.envelope);
    if (!inserted) {
      const existing = this.store.getRelayMessage(incoming.messageId);
      if (!existing || !sameJson(existing.envelope, incoming.envelope)) {
        throw new RelayWorkerError('storage_or_protocol_failure');
      }
      this.logger('duplicate_message');
    }
  }

  private async recoverPendingMessages(): Promise<void> {
    for (const record of this.store.listRecoverableRelayMessages()) {
      if (this.stopRequested) return;
      this.logger('message_recovered');
      await this.claimAndResume(record.messageId, false);
    }
  }

  private async claimAndResume(messageId: string, duplicateDelivery: boolean): Promise<void> {
    const claim = this.store.claimRelayMessage(
      messageId,
      this.ownerId,
      this.leaseDurationMs
    );
    if (claim.status === 'busy') {
      this.logger('message_lease_busy');
      return;
    }
    if (claim.status === 'indeterminate') {
      this.logger('processing_interrupted');
      if (duplicateDelivery) await this.ackDuplicate(messageId);
      return;
    }
    if (claim.status === 'terminal') {
      if (duplicateDelivery) await this.ackDuplicate(messageId);
      return;
    }

    this.activeLeaseMessageId = messageId;
    try {
      await this.resumeMessage(claim.message);
    } finally {
      const current = this.store.getRelayMessage(messageId);
      if (
        !current ||
        current.state === 'replied' ||
        current.state === 'indeterminate' ||
        current.leaseOwner !== this.ownerId
      ) {
        this.activeLeaseMessageId = undefined;
      }
    }
  }

  private async ackDuplicate(messageId: string): Promise<void> {
    await this.client.endpoint_inbox_ack(messageId, {
      timeoutMs: this.requestTimeoutMs
    });
  }

  private async resumeMessage(record: StoredRelayMessage): Promise<void> {
    if (record.state === 'received') {
      try {
        await this.client.endpoint_inbox_ack(record.messageId, {
          timeoutMs: this.requestTimeoutMs
        });
      } catch (error) {
        if (isRelayClientError(error)) {
          this.store.transitionRelayMessage(
            record.messageId,
            this.ownerId,
            { state: 'received', incrementAttempts: true },
            'ack_failed'
          );
        }
        throw error;
      }
      this.store.transitionRelayMessage(record.messageId, this.ownerId, { state: 'acked' });
      record = this.requireStored(record.messageId);
    }

    if (record.state === 'reply_pending') {
      await this.sendStoredReply(record, true);
      return;
    }

    if (record.state === 'acked') {
      this.store.transitionRelayMessage(
        record.messageId,
        this.ownerId,
        { state: 'processing', incrementAttempts: true }
      );
      let reply: RelayReply;
      try {
        reply = storedReply(await this.runHandlerWithLease(record));
      } catch {
        try {
          this.store.transitionRelayMessage(
            record.messageId,
            this.ownerId,
            { state: 'indeterminate', incrementAttempts: true },
            'operation_failed'
          );
        } catch (error) {
          if (!(error instanceof RelayMessageLeaseError)) throw error;
          this.logger('message_lease_lost');
        }
        this.logger('message_processing_failed');
        throw new RelayWorkerError('processing_indeterminate');
      }
      this.store.transitionRelayMessage(
        record.messageId,
        this.ownerId,
        { state: 'reply_pending', reply }
      );
      await this.sendStoredReply(this.requireStored(record.messageId));
    }
  }

  private async runHandlerWithLease(record: StoredRelayMessage): Promise<RelayReply> {
    const controller = new AbortController();
    this.activeHandlerAbortController = controller;
    const heartbeat = setInterval(() => {
      try {
        if (
          !this.store.renewRelayMessageLease(
            record.messageId,
            this.ownerId,
            this.leaseDurationMs
          )
        ) {
          this.logger('message_lease_lost');
          controller.abort();
        }
      } catch {
        this.logger('message_lease_lost');
        controller.abort();
      }
    }, Math.max(1, Math.floor(this.leaseDurationMs / 3)));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      const rejectAborted = (): void => reject(new RelayWorkerError('processing_indeterminate'));
      if (controller.signal.aborted) {
        rejectAborted();
      } else {
        controller.signal.addEventListener('abort', rejectAborted, { once: true });
      }
    });
    try {
      timeout = setTimeout(() => controller.abort(), this.handlerTimeoutMs);
      return await Promise.race([
        Promise.resolve().then(() => this.handler(record.envelope, controller.signal)),
        aborted
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
      clearInterval(heartbeat);
      if (this.shutdownAbortTimer) {
        clearTimeout(this.shutdownAbortTimer);
        this.shutdownAbortTimer = undefined;
      }
      if (this.activeHandlerAbortController === controller) {
        this.activeHandlerAbortController = undefined;
      }
    }
  }

  private async sendStoredReply(
    record: StoredRelayMessage,
    recoveringPersistedReply = false
  ): Promise<void> {
    if (record.reply === undefined) throw new Error('Persisted Relay reply is missing.');
    const reply = recoveringPersistedReply
      ? recoveredStoredReply(record.reply)
      : storedReply(record.reply);
    try {
      await this.client.endpoint_reply(record.messageId, reply, {
        timeoutMs: this.requestTimeoutMs
      });
    } catch (error) {
      if (isRelayClientError(error)) {
        this.store.transitionRelayMessage(
          record.messageId,
          this.ownerId,
          {
            state: 'reply_pending',
            reply: recoveringPersistedReply ? record.reply : reply,
            incrementAttempts: true
          },
          'reply_failed'
        );
      }
      throw error;
    }
    this.store.transitionRelayMessage(record.messageId, this.ownerId, { state: 'replied' });
  }

  private releaseOwnedPendingMessage(): void {
    const messageId = this.activeLeaseMessageId;
    if (!messageId) return;
    this.store.releaseRelayMessageLease(messageId, this.ownerId);
    this.activeLeaseMessageId = undefined;
  }

  private requireStored(messageId: string): StoredRelayMessage {
    const stored = this.store.getRelayMessage(messageId);
    if (!stored) throw new RelayWorkerError('storage_or_protocol_failure');
    return stored;
  }

  private async waitForRetry(delayMs: number): Promise<void> {
    if (this.stopRequested) return;
    const controller = new AbortController();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener('abort', finish);
        this.stopWake = undefined;
        resolve();
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener('abort', finish);
        this.stopWake = undefined;
        reject(error);
      };
      this.stopWake = () => controller.abort();
      controller.signal.addEventListener('abort', finish, { once: true });
      void this.retrySleeper(delayMs, controller.signal).then(finish, fail);
    });
  }
}
