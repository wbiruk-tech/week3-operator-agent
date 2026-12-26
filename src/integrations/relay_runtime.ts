import path from 'node:path';
import { FactoryEndpointStore } from '../persistence/factory_endpoint_store';
import { OperatorDatabase } from '../persistence/database';
import { RelayCrypto } from '../persistence/relay_crypto';
import {
  RelayClient,
  RelayLogger,
  RelaySessionFactory
} from './relay_client';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  RelayMessageHandler,
  RelayWorker,
  RelayWorkerLogger,
  RelayWorkerOptions
} from './relay_worker';

export interface RelayEnvironment {
  SIMHOURS_RELAY_URL?: string;
  SIMHOURS_RELAY_KEY?: string;
  SIMHOURS_STORAGE_KEY?: string;
  OPERATOR_DB_PATH?: string;
}

interface RelayRuntimeBaseOptions {
  environment?: RelayEnvironment;
  dataPath?: string;
  logger?: RelayWorkerLogger;
  clientLogger?: RelayLogger;
  sessionFactory?: RelaySessionFactory;
  fetch?: FetchLike;
  workerOptions?: RelayWorkerOptions;
}

export type RelayRuntimeOptions = RelayRuntimeBaseOptions &
  (
    | { handler: RelayMessageHandler; handlerFactory?: never }
    | {
        handlerFactory: RelayHandlerFactory;
        handler?: never;
      }
  );

export interface RelayRuntime {
  worker: RelayWorker;
  initialize(): Promise<void>;
  close(): Promise<void>;
}

export interface RelayHandlerLifecycle {
  handler: RelayMessageHandler;
  initialize?(): Promise<void>;
  close(): Promise<void>;
}

type RelayHandlerFactoryResult = RelayMessageHandler | RelayHandlerLifecycle;
type RelayHandlerFactory = (
  store: FactoryEndpointStore
) => RelayHandlerFactoryResult;

function required(environment: RelayEnvironment, key: 'SIMHOURS_RELAY_URL' | 'SIMHOURS_RELAY_KEY'): string {
  const value = environment[key]?.trim();
  if (!value) throw new Error(`${key} is required.`);
  return value;
}

export function createRelayRuntime(options: RelayRuntimeOptions): RelayRuntime {
  const environment = options.environment ?? process.env;
  const relayUrl = required(environment, 'SIMHOURS_RELAY_URL');
  const relayKey = required(environment, 'SIMHOURS_RELAY_KEY');
  const databasePath = path.resolve(
    options.dataPath ?? environment.OPERATOR_DB_PATH ?? '.northstar/operator.db'
  );
  const relayCrypto = new RelayCrypto(environment.SIMHOURS_STORAGE_KEY);
  let database: OperatorDatabase | undefined;
  let closeHandler: (() => Promise<void>) | undefined;
  let initializeHandler: (() => Promise<void>) | undefined;
  try {
    database = new OperatorDatabase(databasePath);
    const store = new FactoryEndpointStore(database, relayCrypto);
    const setup = options.handlerFactory?.(store) ?? options.handler;
    const handler =
      typeof setup === 'function'
        ? setup
        : setup?.handler;
    if (typeof setup === 'object' && setup !== null) {
      initializeHandler = setup.initialize
        ? () => setup.initialize!()
        : undefined;
      closeHandler = () => setup.close();
    }
    if (!handler) throw new Error('Relay runtime requires exactly one message handler.');
    const client = new RelayClient(
      relayUrl,
      relayKey,
      options.clientLogger,
      options.sessionFactory,
      options.fetch
    );
    const worker = new RelayWorker(
      client,
      store,
      handler,
      options.logger,
      options.workerOptions
    );
    let closed = false;
    let initialization: Promise<void> | undefined;

    return {
      worker,
      initialize: () => {
        if (closed) return Promise.reject(new Error('Relay runtime is closed.'));
        initialization ??= initializeHandler?.() ?? Promise.resolve();
        return initialization;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        const closeErrors: unknown[] = [];
        try {
          await worker.stop();
        } catch (error) {
          closeErrors.push(error);
        }
        try {
          await closeHandler?.();
        } catch (error) {
          closeErrors.push(error);
        }
        relayCrypto.destroy();
        try {
          database?.close();
        } catch (error) {
          closeErrors.push(error);
        }
        if (closeErrors.length > 0) {
          throw new AggregateError(closeErrors, 'Relay runtime shutdown was incomplete.');
        }
      }
    };
  } catch (error) {
    relayCrypto.destroy();
    try {
      database?.close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Relay runtime initialization failed and database cleanup was incomplete.'
      );
    }
    throw error;
  }
}
