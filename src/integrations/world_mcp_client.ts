import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import Ajv, { AnySchema } from 'ajv';

export interface WorldMcpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const schemaValidator = new Ajv({
  strict: false,
  allErrors: true,
  validateSchema: false
});

export interface WorldMcpSession {
  connect(): Promise<void>;
  listTools(options?: WorldMcpRequestOptions): Promise<{ tools: Tool[] }>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: WorldMcpRequestOptions
  ): Promise<unknown>;
  close(): Promise<void>;
}

export type WorldMcpSessionFactory = (
  url: URL,
  operatorToken: string,
  fetch?: FetchLike
) => WorldMcpSession;

export interface WorldMcpClientOptions {
  sessionFactory?: WorldMcpSessionFactory;
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export class WorldMcpError extends Error {
  constructor(
    readonly code:
      | 'invalid_url'
      | 'expired_credentials'
      | 'connection_failed'
      | 'discovery_failed'
      | 'tool_not_found'
      | 'tool_call_failed'
      | 'response_contains_credential'
      | 'closed'
  ) {
    super(`World MCP operation failed (${code}).`);
    this.name = 'WorldMcpError';
  }
}

function createSdkSession(
  url: URL,
  operatorToken: string,
  fetch?: FetchLike
): WorldMcpSession {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: { Authorization: `Bearer ${operatorToken}` }
    },
    ...(fetch ? { fetch } : {})
  });
  const client = new Client({ name: 'northstar-operator-agent', version: '0.1.0' }, {});

  return {
    connect: async () => {
      await client.connect(transport);
    },
    listTools: async (options) =>
      client.listTools(
        {},
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {})
        }
      ),
    callTool: async (name, args, options) =>
      client.callTool(
        { name, arguments: args },
        undefined,
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {})
        }
      ),
    close: async () => {
      await client.close();
    }
  };
}

function worldUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WorldMcpError('invalid_url');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password
  ) {
    throw new WorldMcpError('invalid_url');
  }
  return url;
}

function containsCredential(value: unknown, credential: string): boolean {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized !== 'string' || serialized.includes(credential);
  } catch {
    return true;
  }
}

function freezeDeep<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

function timed<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new WorldMcpError('connection_failed')),
      timeoutMs
    );
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        reject(new WorldMcpError('connection_failed'));
      }
    );
  });
}

export class WorldMcpClient {
  private closed = false;

  private constructor(
    private readonly session: WorldMcpSession,
    private readonly operatorToken: string,
    private readonly expiresAtMs: number,
    private readonly now: () => number,
    private readonly timeoutMs: number,
    readonly tools: readonly Tool[],
    private readonly validators: ReadonlyMap<
      string,
      (args: unknown) => boolean
    >
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  validateToolArguments(name: string, args: Record<string, unknown>): boolean {
    if (this.closed || !this.tools.some((tool) => tool.name === name)) return false;
    return this.validators.get(name)?.(args) === true;
  }

  containsCredential(value: unknown): boolean {
    return containsCredential(value, this.operatorToken);
  }

  static async connect(
    rawUrl: string,
    operatorToken: string,
    expiresAt: string,
    options: WorldMcpClientOptions = {}
  ): Promise<WorldMcpClient> {
    const url = worldUrl(rawUrl);
    const token = operatorToken.trim();
    const expiresAtMs = Date.parse(expiresAt);
    const now = options.now ?? Date.now;
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!token) throw new WorldMcpError('connection_failed');
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now()) {
      throw new WorldMcpError('expired_credentials');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('World MCP timeout must be a positive integer.');
    }

    let session: WorldMcpSession | undefined;
    try {
      if (options.signal?.aborted) throw new WorldMcpError('connection_failed');
      session = (options.sessionFactory ?? createSdkSession)(
        url,
        token,
        options.fetch
      );
      await timed(session.connect(), timeoutMs);
      if (options.signal?.aborted) throw new WorldMcpError('connection_failed');
      if (expiresAtMs <= now()) throw new WorldMcpError('expired_credentials');

      let discovered: { tools: Tool[] };
      try {
        discovered = await session.listTools({
          timeoutMs,
          ...(options.signal ? { signal: options.signal } : {})
        });
      } catch {
        throw new WorldMcpError('discovery_failed');
      }
      if (expiresAtMs <= now()) throw new WorldMcpError('expired_credentials');
      if (
        !Array.isArray(discovered.tools) ||
        discovered.tools.some(
          (tool) =>
            typeof tool?.name !== 'string' ||
            !tool.name ||
            typeof tool.inputSchema !== 'object' ||
            tool.inputSchema === null
        )
      ) {
        throw new WorldMcpError('discovery_failed');
      }
      const toolNames = new Set(discovered.tools.map((tool) => tool.name));
      if (toolNames.size !== discovered.tools.length) {
        throw new WorldMcpError('discovery_failed');
      }
      if (containsCredential(discovered.tools, token)) {
        throw new WorldMcpError('response_contains_credential');
      }
      const tools = freezeDeep(structuredClone(discovered.tools));
      let validators: Map<string, (args: unknown) => boolean>;
      try {
        validators = new Map(
          tools.map((tool) => [
            tool.name,
            schemaValidator.compile(tool.inputSchema as AnySchema)
          ])
        );
      } catch {
        throw new WorldMcpError('discovery_failed');
      }
      return new WorldMcpClient(
        session,
        token,
        expiresAtMs,
        now,
        timeoutMs,
        tools,
        validators
      );
    } catch (error) {
      if (session) {
        try {
          await session.close();
        } catch {
          throw new AggregateError(
            [new WorldMcpError('connection_failed'), new WorldMcpError('closed')],
            'World MCP initialization failed and connection cleanup was incomplete.'
          );
        }
      }
      if (error instanceof WorldMcpError) throw error;
      throw new WorldMcpError('connection_failed');
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: WorldMcpRequestOptions = {}
  ): Promise<unknown> {
    if (this.closed) throw new WorldMcpError('closed');
    if (this.expiresAtMs <= this.now()) {
      await this.close();
      throw new WorldMcpError('expired_credentials');
    }
    if (!this.tools.some((tool) => tool.name === name)) {
      throw new WorldMcpError('tool_not_found');
    }
    if (!this.validateToolArguments(name, args)) {
      throw new WorldMcpError('tool_call_failed');
    }
    if (this.containsCredential(args)) {
      throw new WorldMcpError('response_contains_credential');
    }
    let result: unknown;
    try {
      result = await this.session.callTool(name, args, {
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {})
      });
    } catch {
      throw new WorldMcpError('tool_call_failed');
    }
    if (this.expiresAtMs <= this.now()) {
      await this.close();
      throw new WorldMcpError('expired_credentials');
    }
    if (containsCredential(result, this.operatorToken)) {
      throw new WorldMcpError('response_contains_credential');
    }
    if (
      typeof result === 'object' &&
      result !== null &&
      'isError' in result &&
      result.isError === true
    ) {
      throw new WorldMcpError('tool_call_failed');
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.session.close();
    } catch {
      throw new WorldMcpError('closed');
    }
  }
}
