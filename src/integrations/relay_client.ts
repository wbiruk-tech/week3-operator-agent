import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

export type RelayFailureKind = 'transient' | 'permanent';

export interface RelayRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RelayToolResult {
  [key: string]: unknown;
  isError?: boolean;
  content?: unknown[];
  structuredContent?: Record<string, unknown>;
}

export interface RelayInboxItemDiagnostics {
  exists: boolean | null;
  type:
    | 'unavailable'
    | 'absent'
    | 'object'
    | 'array'
    | 'string'
    | 'number'
    | 'boolean'
    | 'null'
    | 'unknown';
  empty: boolean | null;
  fieldNames: string[];
  fieldNamesTruncated: boolean;
}

export interface RelayInboxDiagnostics {
  contentExists: boolean;
  contentBlockCount: number | null;
  contentBlockTypes: string[];
  contentBlockTypesTruncated: boolean;
  structuredContentExists: boolean;
  structuredContentTopLevelKeys: string[];
  structuredContentKeysTruncated: boolean;
  structuredContentItem: RelayInboxItemDiagnostics;
  isError: 'true' | 'false' | 'absent';
  textJson: Array<{
    blockIndex: number;
    status: 'valid' | 'invalid' | 'skipped_size_limit';
    topLevelKeys: string[];
    nestedKeyPaths: string[];
    keysTruncated: boolean;
    item: RelayInboxItemDiagnostics;
  }>;
  textBlocksTruncated: boolean;
  itemMessageIdFound: boolean;
}

export interface RelayToolFailureDiagnostics {
  kind: 'tool_failure';
  operation: 'poll' | 'ack' | 'reply';
  isError: 'true' | 'false' | 'absent';
  sanitizedErrorCode: string | null;
  textBlocks: RelayToolFailureTextBlockDiagnostics[];
  textBlocksTruncated: boolean;
  contentExists: boolean;
  contentBlockCount: number | null;
  contentBlockCountTruncated: boolean;
  contentBlockTypes: string[];
  contentBlockTypesTruncated: boolean;
  structuredContentExists: boolean;
  structuredContentTopLevelKeys: string[];
  structuredContentKeysTruncated: boolean;
}

export interface RelayToolFailureTextBlockDiagnostics {
  blockIndex: number | null;
  format:
    | 'valid_json_object'
    | 'valid_json_array'
    | 'valid_json_scalar'
    | 'invalid_json'
    | 'not_text'
    | 'absent'
    | 'skipped_size_limit';
  characterLength: number | null;
  utf8ByteLength: number | null;
  topLevelKeys: string[];
  nestedKeys: string[];
  keysTruncated: boolean;
}

export interface RelayOperations {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  reconnect(): Promise<void>;
  endpoint_inbox_next(waitSeconds?: number, options?: RelayRequestOptions): Promise<RelayToolResult>;
  endpoint_inbox_ack(messageId: string, options?: RelayRequestOptions): Promise<RelayToolResult>;
  endpoint_reply(
    messageId: string,
    reply: RelayReply,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult>;
}

export interface RelaySession {
  connect(): Promise<void>;
  close(): Promise<void>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult>;
}

export type RelayLogEvent =
  | 'connected'
  | 'previous_session_close_failed'
  | 'connection_failed'
  | 'disconnect_failed'
  | 'poll_failed'
  | 'ack_failed'
  | 'reply_failed';

export type RelayLogger = (
  event: RelayLogEvent,
  inboxDiagnostics?: RelayInboxDiagnostics,
  toolFailureDiagnostics?: RelayToolFailureDiagnostics
) => void;
export type RelaySessionFactory = (
  url: URL,
  headers: Readonly<Record<string, string>>,
  fetch?: FetchLike
) => RelaySession;

export class RelayClientError extends Error {
  constructor(
    readonly operation: 'connect' | 'poll' | 'ack' | 'reply' | 'disconnect',
    readonly kind: RelayFailureKind = 'transient'
  ) {
    super(`Sim Hours Relay ${operation} failed.`);
    this.name = 'RelayClientError';
  }
}

export type RelayReply = { output: unknown } | { error: unknown };

const MAX_DIAGNOSTIC_BLOCKS = 8;
const MAX_DIAGNOSTIC_TEXT_BLOCKS = 4;
const MAX_DIAGNOSTIC_KEYS = 8;
const MAX_DIAGNOSTIC_KEY_LENGTH = 32;
const MAX_RELAY_ERROR_CODE_LENGTH = 64;
const MAX_JSON_INSPECTION_BYTES = 8_192;
const MAX_RELAY_FAILURE_JSON_DEPTH = 2;
const MAX_JSON_INSPECTION_DEPTH = 3;
const MAX_JSON_KEY_WALK_DEPTH = 16;
const SAFE_CONTENT_BLOCK_TYPES = new Set([
  'text',
  'image',
  'audio',
  'resource',
  'resource_link'
]);
const SENSITIVE_KEY_NAME =
  /(?:password|passphrase|secret|token|credential|authorization|authentication|cookie|bearer|(?:^|[^a-z0-9])auth(?:$|[^a-z0-9])|(?:api|private|access|refresh|signing|encryption|client|session)[_-]?(?:key|secret|token|credential))/i;

function safeDiagnosticKeyName(key: string): string {
  const normalizedKey = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  if (
    key.length > MAX_DIAGNOSTIC_KEY_LENGTH ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
    SENSITIVE_KEY_NAME.test(normalizedKey)
  ) {
    return '[redacted]';
  }
  return key;
}

function boundedObjectKeys(
  value: Record<string, unknown>
): { keys: string[]; truncated: boolean } {
  const keys: string[] = [];
  let truncated = false;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (keys.length === MAX_DIAGNOSTIC_KEYS) {
      truncated = true;
      break;
    }
    keys.push(key);
  }
  return { keys, truncated };
}

function safeRelayErrorCode(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_RELAY_ERROR_CODE_LENGTH &&
    /^[A-Za-z0-9_.:-]+$/.test(value)
    ? value
    : null;
}

function extractRelayErrorCode(blocks: unknown[]): string | null {
  const inspectedBlocks = blocks.slice(0, MAX_DIAGNOSTIC_BLOCKS);
  let inspectedTextBlocks = 0;
  for (const block of inspectedBlocks) {
    if (
      typeof block !== 'object' ||
      block === null ||
      !('type' in block) ||
      block.type !== 'text' ||
      !('text' in block) ||
      typeof block.text !== 'string'
    ) {
      continue;
    }
    if (inspectedTextBlocks === MAX_DIAGNOSTIC_TEXT_BLOCKS) break;
    inspectedTextBlocks++;

    const text = block.text;
    if (boundedUtf8ByteLength(text) === null) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
    const response = parsed as Record<string, unknown>;
    const topLevelCode = safeRelayErrorCode(response.code);
    if (topLevelCode !== null) return topLevelCode;

    const error = response.error;
    if (
      typeof error === 'object' &&
      error !== null &&
      !Array.isArray(error) &&
      Object.hasOwn(error, 'code')
    ) {
      const nestedCode = safeRelayErrorCode((error as Record<string, unknown>).code);
      if (nestedCode !== null) return nestedCode;
    }
  }
  return null;
}

function boundedUtf8ByteLength(text: string): number | null {
  if (text.length > MAX_JSON_INSPECTION_BYTES) return null;
  let byteLength = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text.charCodeAt(index);
    if (character <= 0x7f) {
      byteLength += 1;
    } else if (character <= 0x7ff) {
      byteLength += 2;
    } else if (
      character >= 0xd800 &&
      character <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      byteLength += 4;
      index++;
    } else {
      byteLength += 3;
    }
    if (byteLength > MAX_JSON_INSPECTION_BYTES) return null;
  }
  return byteLength;
}

function summarizeRelayFailureJsonKeys(value: Record<string, unknown>): {
  topLevelKeys: string[];
  nestedKeys: string[];
  keysTruncated: boolean;
} {
  const topLevelKeys: string[] = [];
  const nestedKeys: string[] = [];
  const pending = [{ value, depth: 0 }];
  let keysTruncated = false;
  let reportedKeyCount = 0;

  for (let index = 0; index < pending.length; index++) {
    const current = pending[index];
    const { keys, truncated } = boundedObjectKeys(current.value);
    keysTruncated ||= truncated;
    for (const key of keys) {
      if (reportedKeyCount >= MAX_DIAGNOSTIC_KEYS) {
        keysTruncated = true;
        break;
      }
      const child = current.value[key];
      const safeKey = safeDiagnosticKeyName(key);
      if (current.depth === 0) topLevelKeys.push(safeKey);
      else nestedKeys.push(safeKey);
      reportedKeyCount++;

      if (typeof child === 'object' && child !== null) {
        if (
          current.depth >= MAX_RELAY_FAILURE_JSON_DEPTH ||
          Array.isArray(child) ||
          reportedKeyCount >= MAX_DIAGNOSTIC_KEYS
        ) {
          keysTruncated = true;
        } else {
          pending.push({
            value: child as Record<string, unknown>,
            depth: current.depth + 1
          });
        }
      }
    }
    if (reportedKeyCount >= MAX_DIAGNOSTIC_KEYS && index + 1 < pending.length) {
      keysTruncated = true;
      break;
    }
  }

  return { topLevelKeys, nestedKeys, keysTruncated };
}

function summarizeRelayFailureText(
  text: string,
  blockIndex: number
): RelayToolFailureTextBlockDiagnostics {
  const utf8ByteLength = boundedUtf8ByteLength(text);
  const emptyKeys = { topLevelKeys: [], nestedKeys: [], keysTruncated: false };
  if (utf8ByteLength === null) {
    return {
      blockIndex,
      format: 'skipped_size_limit',
      characterLength: text.length,
      utf8ByteLength: null,
      ...emptyKeys
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      blockIndex,
      format: 'invalid_json',
      characterLength: text.length,
      utf8ByteLength,
      ...emptyKeys
    };
  }

  if (Array.isArray(parsed)) {
    return {
      blockIndex,
      format: 'valid_json_array',
      characterLength: text.length,
      utf8ByteLength,
      ...emptyKeys
    };
  }
  if (typeof parsed === 'object' && parsed !== null) {
    return {
      blockIndex,
      format: 'valid_json_object',
      characterLength: text.length,
      utf8ByteLength,
      ...summarizeRelayFailureJsonKeys(parsed as Record<string, unknown>)
    };
  }
  return {
    blockIndex,
    format: 'valid_json_scalar',
    characterLength: text.length,
    utf8ByteLength,
    ...emptyKeys
  };
}

function summarizeTopLevelItem(value: unknown): RelayInboxItemDiagnostics {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.hasOwn(value, 'item')
  ) {
    return {
      exists: false,
      type: 'absent',
      empty: null,
      fieldNames: [],
      fieldNamesTruncated: false
    };
  }

  const item = (value as Record<string, unknown>).item;
  if (item === null) {
    return {
      exists: true,
      type: 'null',
      empty: null,
      fieldNames: [],
      fieldNamesTruncated: false
    };
  }
  if (Array.isArray(item)) {
    return {
      exists: true,
      type: 'array',
      empty: item.length === 0,
      fieldNames: [],
      fieldNamesTruncated: false
    };
  }
  if (typeof item === 'object') {
    const { keys, truncated } = boundedObjectKeys(item as Record<string, unknown>);
    return {
      exists: true,
      type: 'object',
      empty: keys.length === 0 && !truncated,
      fieldNames: keys.map(safeDiagnosticKeyName),
      fieldNamesTruncated: truncated
    };
  }
  if (typeof item === 'string') {
    return {
      exists: true,
      type: 'string',
      empty: null,
      fieldNames: [],
      fieldNamesTruncated: false
    };
  }
  if (typeof item === 'number') {
    return {
      exists: true,
      type: 'number',
      empty: null,
      fieldNames: [],
      fieldNamesTruncated: false
    };
  }
  if (typeof item === 'boolean') {
    return {
      exists: true,
      type: 'boolean',
      empty: null,
      fieldNames: [],
      fieldNamesTruncated: false
    };
  }
  return {
    exists: true,
    type: 'unknown',
    empty: null,
    fieldNames: [],
    fieldNamesTruncated: false
  };
}

function unavailableItemDiagnostics(): RelayInboxItemDiagnostics {
  return {
    exists: null,
    type: 'unavailable',
    empty: null,
    fieldNames: [],
    fieldNamesTruncated: false
  };
}

function collectJsonKeyNames(
  value: unknown,
  topLevelKeys: string[],
  nestedKeyPaths: string[]
): boolean {
  let truncated = false;
  const visit = (
    current: unknown,
    depth: number,
    parentPath: string,
    ancestors: Set<object>,
    walkDepth: number
  ): void => {
    if (
      typeof current !== 'object' ||
      current === null ||
      ancestors.has(current)
    ) {
      return;
    }
    if (walkDepth > MAX_JSON_KEY_WALK_DEPTH) {
      truncated = true;
      return;
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(current);
    if (Array.isArray(current)) {
      if (depth >= MAX_JSON_INSPECTION_DEPTH) {
        if (current.length > 0) truncated = true;
        return;
      }
      for (const item of current.slice(0, 2)) {
        visit(item, depth, `${parentPath}[]`, nextAncestors, walkDepth + 1);
      }
      if (current.length > 2) truncated = true;
      return;
    }

    const record = current as Record<string, unknown>;
    const { keys, truncated: keysTruncated } = boundedObjectKeys(record);
    truncated ||= keysTruncated;
    for (const key of keys) {
      const safeKey = safeDiagnosticKeyName(key);
      const keyPath = parentPath ? `${parentPath}.${safeKey}` : safeKey;
      if (depth === 0 && !parentPath) {
        topLevelKeys.push(safeKey);
      } else if (nestedKeyPaths.length < MAX_DIAGNOSTIC_KEYS) {
        nestedKeyPaths.push(keyPath);
      } else {
        truncated = true;
      }
      const child = record[key];
      if (depth < MAX_JSON_INSPECTION_DEPTH) {
        visit(child, depth + 1, keyPath, nextAncestors, walkDepth + 1);
      } else if (typeof child === 'object' && child !== null) {
        truncated = true;
      }
    }
  };

  visit(value, 0, '', new Set(), 0);
  return truncated;
}

function hasNonblankItemMessageId(value: unknown): boolean {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.hasOwn(value, 'item')
  ) {
    return false;
  }
  const item = (value as Record<string, unknown>).item;
  if (
    typeof item !== 'object' ||
    item === null ||
    Array.isArray(item) ||
    !Object.hasOwn(item, 'message_id')
  ) {
    return false;
  }
  const messageId = (item as Record<string, unknown>).message_id;
  return typeof messageId === 'string' && messageId.trim().length > 0;
}

function summarizeTextJson(
  text: string,
  blockIndex: number
): {
  diagnostic: RelayInboxDiagnostics['textJson'][number];
  itemMessageIdFound: boolean;
} {
  const emptyKeys = { topLevelKeys: [], nestedKeyPaths: [], keysTruncated: false };
  if (
    text.length > MAX_JSON_INSPECTION_BYTES ||
    Buffer.byteLength(text, 'utf8') > MAX_JSON_INSPECTION_BYTES
  ) {
    return {
      diagnostic: {
        blockIndex,
        status: 'skipped_size_limit',
        ...emptyKeys,
        item: unavailableItemDiagnostics()
      },
      itemMessageIdFound: false
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      diagnostic: {
        blockIndex,
        status: 'invalid',
        ...emptyKeys,
        item: unavailableItemDiagnostics()
      },
      itemMessageIdFound: false
    };
  }
  const topLevelKeys: string[] = [];
  const nestedKeyPaths: string[] = [];
  const keysTruncated = collectJsonKeyNames(parsed, topLevelKeys, nestedKeyPaths);
  const item = summarizeTopLevelItem(parsed);
  return {
    diagnostic: {
      blockIndex,
      status: 'valid',
      topLevelKeys,
      nestedKeyPaths,
      keysTruncated,
      item
    },
    itemMessageIdFound: hasNonblankItemMessageId(parsed)
  };
}

export function summarizeRelayInboxResult(
  result: RelayToolResult
): RelayInboxDiagnostics {
  const contentExists = Object.hasOwn(result, 'content');
  const blocks = Array.isArray(result.content) ? result.content : [];
  const inspectedBlocks = blocks.slice(0, MAX_DIAGNOSTIC_BLOCKS);
  const contentBlockTypes = inspectedBlocks.map((block) => {
    if (
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      typeof block.type === 'string' &&
      SAFE_CONTENT_BLOCK_TYPES.has(block.type)
    ) {
      return block.type;
    }
    return 'other';
  });
  const structuredContentExists = Object.hasOwn(result, 'structuredContent');
  const structuredContent =
    typeof result.structuredContent === 'object' &&
    result.structuredContent !== null &&
    !Array.isArray(result.structuredContent)
      ? result.structuredContent
      : undefined;
  const structuredKeys = structuredContent
    ? boundedObjectKeys(structuredContent)
    : { keys: [], truncated: false };
  const structuredContentItem = structuredContent
    ? summarizeTopLevelItem(structuredContent)
    : unavailableItemDiagnostics();
  const textJson: RelayInboxDiagnostics['textJson'] = [];
  let textBlocksTruncated = blocks.length > MAX_DIAGNOSTIC_BLOCKS;
  let itemMessageIdFound = structuredContent
    ? hasNonblankItemMessageId(structuredContent)
    : false;

  for (let index = 0; index < inspectedBlocks.length; index++) {
    const block = inspectedBlocks[index];
    if (
      typeof block !== 'object' ||
      block === null ||
      !('text' in block) ||
      typeof block.text !== 'string'
    ) {
      continue;
    }
    if (textJson.length === MAX_DIAGNOSTIC_TEXT_BLOCKS) {
      textBlocksTruncated = true;
      break;
    }
    const summary = summarizeTextJson(block.text, index);
    textJson.push(summary.diagnostic);
    itemMessageIdFound ||= summary.itemMessageIdFound;
  }

  return {
    contentExists,
    contentBlockCount: contentExists
      ? Array.isArray(result.content)
        ? result.content.length
        : null
      : null,
    contentBlockTypes,
    contentBlockTypesTruncated: blocks.length > MAX_DIAGNOSTIC_BLOCKS,
    structuredContentExists,
    structuredContentTopLevelKeys: structuredKeys.keys.map(safeDiagnosticKeyName),
    structuredContentKeysTruncated: structuredKeys.truncated,
    structuredContentItem,
    isError:
      result.isError === true
        ? 'true'
        : result.isError === false
          ? 'false'
          : 'absent',
    textJson,
    textBlocksTruncated,
    itemMessageIdFound
  };
}

function summarizeRelayToolFailure(
  result: RelayToolResult,
  operation: 'poll' | 'ack' | 'reply'
): RelayToolFailureDiagnostics {
  const contentExists = Object.hasOwn(result, 'content');
  const blocks = Array.isArray(result.content) ? result.content : [];
  const inspectedBlocks = blocks.slice(0, MAX_DIAGNOSTIC_BLOCKS);
  const contentBlockTypes = inspectedBlocks.map((block) => {
    if (
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      typeof block.type === 'string' &&
      SAFE_CONTENT_BLOCK_TYPES.has(block.type)
    ) {
      return block.type;
    }
    return 'other';
  });
  const structuredContentExists = Object.hasOwn(result, 'structuredContent');
  const structuredContent =
    typeof result.structuredContent === 'object' &&
    result.structuredContent !== null &&
    !Array.isArray(result.structuredContent)
      ? result.structuredContent
      : undefined;
  const structuredKeys = structuredContent
    ? boundedObjectKeys(structuredContent)
    : { keys: [], truncated: false };
  const textBlocks: RelayToolFailureTextBlockDiagnostics[] = [];
  let textBlocksTruncated = blocks.length > MAX_DIAGNOSTIC_BLOCKS;
  let inspectedTextBlocks = 0;
  for (let index = 0; index < inspectedBlocks.length; index++) {
    const block = inspectedBlocks[index];
    if (
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      if (inspectedTextBlocks === MAX_DIAGNOSTIC_TEXT_BLOCKS) {
        textBlocksTruncated = true;
        continue;
      }
      inspectedTextBlocks++;
      textBlocks.push(summarizeRelayFailureText(block.text, index));
    } else {
      textBlocks.push({
        blockIndex: index,
        format: 'not_text',
        characterLength: null,
        utf8ByteLength: null,
        topLevelKeys: [],
        nestedKeys: [],
        keysTruncated: false
      });
    }
  }
  if (blocks.length === 0) {
    textBlocks.push({
      blockIndex: null,
      format: 'absent',
      characterLength: null,
      utf8ByteLength: null,
      topLevelKeys: [],
      nestedKeys: [],
      keysTruncated: false
    });
  }

  return {
    kind: 'tool_failure',
    operation,
    isError:
      result.isError === true
        ? 'true'
        : result.isError === false
          ? 'false'
          : 'absent',
    sanitizedErrorCode: extractRelayErrorCode(blocks),
    textBlocks,
    textBlocksTruncated,
    contentExists,
    contentBlockCount: Array.isArray(result.content)
      ? Math.min(blocks.length, MAX_DIAGNOSTIC_BLOCKS)
      : null,
    contentBlockCountTruncated: blocks.length > MAX_DIAGNOSTIC_BLOCKS,
    contentBlockTypes,
    contentBlockTypesTruncated: blocks.length > MAX_DIAGNOSTIC_BLOCKS,
    structuredContentExists,
    structuredContentTopLevelKeys: structuredKeys.keys.map(safeDiagnosticKeyName),
    structuredContentKeysTruncated: structuredKeys.truncated
  };
}

function createSdkSession(
  url: URL,
  headers: Readonly<Record<string, string>>,
  fetch?: FetchLike
): RelaySession {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { ...headers } },
    ...(fetch ? { fetch } : {})
  });
  const client = new Client({ name: 'northstar-operator-agent', version: '0.1.0' }, {});

  return {
    connect: async () => {
      await client.connect(transport);
    },
    close: async () => {
      await client.close();
    },
    callTool: async (name, args, options) => {
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {})
        }
      );
      return result;
    }
  };
}

function failureKind(error: unknown): RelayFailureKind {
  if (error instanceof RelayClientError) return error.kind;
  if (error instanceof UnauthorizedError) return 'permanent';
  if (error instanceof StreamableHTTPError) {
    const status = error.code;
    return status === 408 || status === 425 || status === 429 ||
      (status !== undefined && status >= 500)
      ? 'transient'
      : 'permanent';
  }
  if (error instanceof McpError) {
    return error.code === ErrorCode.RequestTimeout ||
      error.code === ErrorCode.ConnectionClosed
      ? 'transient'
      : 'permanent';
  }
  if (error instanceof TypeError || (error instanceof Error && error.name === 'AbortError')) {
    return 'transient';
  }
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    const cause = error.cause;
    if (
      typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      typeof cause.code === 'string' &&
      /^(ECONN|EHOST|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR)/.test(cause.code)
    ) {
      return 'transient';
    }
  }
  return 'permanent';
}

function validateRelayUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('SIMHOURS_RELAY_URL must be a valid HTTPS URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('SIMHOURS_RELAY_URL must be an HTTPS URL without embedded credentials.');
  }
  return url;
}

function safeConsoleLogger(
  event: RelayLogEvent,
  inboxDiagnostics?: RelayInboxDiagnostics,
  toolFailureDiagnostics?: RelayToolFailureDiagnostics
): void {
  const diagnostics = inboxDiagnostics ?? toolFailureDiagnostics;
  console.info(
    `[Relay] ${event}`,
    ...(diagnostics ? [JSON.stringify(diagnostics)] : [])
  );
}

export class RelayClient {
  private readonly url: URL;
  private readonly headers: Readonly<Record<string, string>>;
  private session: RelaySession;
  private connected = false;

  constructor(
    relayUrl: string,
    relayKey: string,
    private readonly logger: RelayLogger = safeConsoleLogger,
    private readonly sessionFactory: RelaySessionFactory = createSdkSession,
    fetch?: FetchLike
  ) {
    if (!relayKey.trim()) throw new Error('SIMHOURS_RELAY_KEY is required.');
    this.url = validateRelayUrl(relayUrl);
    this.headers = { Authorization: `Bearer ${relayKey}` };
    this.fetch = fetch;
    try {
      this.session = this.sessionFactory(this.url, this.headers, fetch);
    } catch {
      throw new Error('Sim Hours Relay client could not be initialized.');
    }
  }

  private readonly fetch?: FetchLike;

  async connect(): Promise<void> {
    if (this.connected) return;
    try {
      await this.session.connect();
      this.connected = true;
      this.logger('connected');
    } catch (error) {
      this.connected = false;
      this.logger('connection_failed');
      throw new RelayClientError('connect', failureKind(error));
    }
  }

  async disconnect(): Promise<void> {
    try {
      await this.session.close();
      this.connected = false;
    } catch {
      this.connected = false;
      this.logger('disconnect_failed');
      throw new RelayClientError('disconnect');
    }
  }

  async reconnect(): Promise<void> {
    const oldSession = this.session;
    this.connected = false;
    try {
      await oldSession.close();
    } catch {
      this.logger('previous_session_close_failed');
    }
    try {
      this.session = this.sessionFactory(this.url, this.headers, this.fetch);
    } catch {
      this.logger('connection_failed');
      throw new RelayClientError('connect');
    }
    await this.connect();
  }

  async endpoint_inbox_next(
    waitSeconds = 20,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult> {
    if (!Number.isFinite(waitSeconds)) {
      throw new Error('Relay poll wait must be a finite number.');
    }
    const boundedWait = Math.min(Math.max(Math.floor(waitSeconds), 0), 25);
    return this.call('endpoint_inbox_next', { wait_s: boundedWait }, 'poll', options);
  }

  async endpoint_inbox_ack(
    messageId: string,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult> {
    if (!messageId.trim()) throw new Error('Relay message ID is required.');
    return this.call('endpoint_inbox_ack', { message_id: messageId }, 'ack', options);
  }

  async endpoint_reply(
    messageId: string,
    reply: RelayReply,
    options?: RelayRequestOptions
  ): Promise<RelayToolResult> {
    if (!messageId.trim()) throw new Error('Relay message ID is required.');
    if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
      throw new Error('Relay reply must contain exactly one of output or error.');
    }
    const hasOutput = Object.hasOwn(reply, 'output');
    const hasError = Object.hasOwn(reply, 'error');
    if (hasOutput === hasError) {
      throw new Error('Relay reply must contain exactly one of output or error.');
    }
    return this.call('endpoint_reply', { message_id: messageId, ...reply }, 'reply', options);
  }

  private async call(
    name: string,
    args: Record<string, unknown>,
    operation: 'poll' | 'ack' | 'reply',
    options?: RelayRequestOptions
  ): Promise<RelayToolResult> {
    if (!this.connected) throw new RelayClientError(operation, 'permanent');
    let inboxDiagnostics: RelayInboxDiagnostics | undefined;
    let toolFailureDiagnostics: RelayToolFailureDiagnostics | undefined;
    try {
      const result = await this.session.callTool(name, args, options);
      if (result.isError) {
        if (operation === 'poll') {
          inboxDiagnostics = summarizeRelayInboxResult(result);
        } else {
          toolFailureDiagnostics = summarizeRelayToolFailure(result, operation);
        }
        throw new RelayClientError(operation, 'permanent');
      }
      return result;
    } catch (error) {
      const failureEvents = {
        poll: 'poll_failed',
        ack: 'ack_failed',
        reply: 'reply_failed'
      } as const;
      this.logger(failureEvents[operation], inboxDiagnostics, toolFailureDiagnostics);
      throw new RelayClientError(operation, failureKind(error));
    }
  }
}
