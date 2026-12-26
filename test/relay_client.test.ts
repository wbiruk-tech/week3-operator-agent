import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RelayClient,
  RelayClientError,
  RelaySession,
  RelaySessionFactory,
  RelayToolResult,
  summarizeRelayInboxResult
} from '../src/integrations/relay_client';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

class MockSession implements RelaySession {
  connected = false;
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  failure?: Error;
  result?: RelayToolResult;

  async connect(): Promise<void> {
    this.connected = true;
  }

  async close(): Promise<void> {
    this.connected = false;
  }

  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ name, args });
    if (this.failure) throw this.failure;
    return this.result ?? { content: [{ type: 'text', text: 'mocked' }] };
  }
}

test('Relay client requires HTTPS and a separately supplied Relay key', () => {
  assert.throws(
    () => new RelayClient('http://relay.example', 'synthetic-key'),
    /must be an HTTPS URL/
  );
  assert.throws(
    () => new RelayClient('https://user:password@relay.example', 'synthetic-key'),
    /without embedded credentials/
  );
  assert.throws(
    () => new RelayClient('https://relay.example', ' '),
    /SIMHOURS_RELAY_KEY is required/
  );
});

test('Relay client uses bearer auth and calls only the generic inbox/ack/reply tools', async () => {
  const session = new MockSession();
  let capturedUrl: URL | undefined;
  let capturedHeaders: Readonly<Record<string, string>> | undefined;
  const factory: RelaySessionFactory = (url, headers) => {
    capturedUrl = url;
    capturedHeaders = headers;
    return session;
  };
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    () => {},
    factory
  );

  await client.connect();
  assert.equal(capturedUrl?.href, 'https://relay.example/mcp');
  assert.equal(capturedHeaders?.Authorization, 'Bearer synthetic-relay-key');
  await client.endpoint_inbox_next(90);
  await client.endpoint_inbox_ack('synthetic-message-id');
  await client.endpoint_reply('synthetic-message-id', { output: { ok: true } });
  await client.endpoint_reply('synthetic-message-id', { error: { code: 'mock' } });

  assert.deepEqual(session.calls, [
    { name: 'endpoint_inbox_next', args: { wait_s: 25 } },
    { name: 'endpoint_inbox_ack', args: { message_id: 'synthetic-message-id' } },
    {
      name: 'endpoint_reply',
      args: { message_id: 'synthetic-message-id', output: { ok: true } }
    },
    {
      name: 'endpoint_reply',
      args: { message_id: 'synthetic-message-id', error: { code: 'mock' } }
    }
  ]);
  await client.disconnect();
});

test('Streamable HTTP SDK handshake and tool calls use the mocked authenticated fetch', async () => {
  const requests: Array<{ method: string; params: unknown }> = [];
  const mockFetch: FetchLike = async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer mocked-sdk-key');
    const request = JSON.parse(String(init?.body)) as {
      id?: number | string;
      method: string;
      params?: unknown;
    };
    requests.push({ method: request.method, params: request.params });
    if (request.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-relay', version: '1.0.0' }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (request.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (request.method === 'tools/call') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: { content: [{ type: 'text', text: 'mocked MCP result' }] }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected mocked MCP request.');
  };
  const client = new RelayClient(
    'https://relay.example/mcp',
    'mocked-sdk-key',
    () => {},
    undefined,
    mockFetch
  );

  await client.connect();
  const response = await client.endpoint_inbox_next(3);
  assert.deepEqual(response.content, [{ type: 'text', text: 'mocked MCP result' }]);
  await client.endpoint_inbox_ack('sdk-message-id');
  await client.endpoint_reply('sdk-message-id', { output: { accepted: true } });
  await client.endpoint_reply('sdk-message-id', { error: { code: 'mocked' } });
  await client.disconnect();
  assert.deepEqual(requests.map((request) => request.method), [
    'initialize',
    'notifications/initialized',
    'tools/call',
    'tools/call',
    'tools/call',
    'tools/call'
  ]);
  assert.deepEqual(
    requests.filter((request) => request.method === 'tools/call').map((request) => request.params),
    [
      { name: 'endpoint_inbox_next', arguments: { wait_s: 3 } },
      { name: 'endpoint_inbox_ack', arguments: { message_id: 'sdk-message-id' } },
      {
        name: 'endpoint_reply',
        arguments: { message_id: 'sdk-message-id', output: { accepted: true } }
      },
      {
        name: 'endpoint_reply',
        arguments: { message_id: 'sdk-message-id', error: { code: 'mocked' } }
      }
    ]
  );
});

test('inbox diagnostics summarize result shapes without exposing response values', () => {
  const messageId = 'diagnostic-message-id-canary';
  const body = 'diagnostic-message-body-canary';
  const tokenValue = 'diagnostic-secret-token-canary';
  const textResult: RelayToolResult = {
    content: [{
      type: 'text',
      text: JSON.stringify({
        item: {
          message_id: messageId,
          body,
          details: { subject: 'diagnostic-subject-canary' }
        }
      })
    }]
  };
  const structuredResult: RelayToolResult = {
    structuredContent: {
      item: { message_id: messageId, body }
    }
  };
  const bothResult: RelayToolResult = {
    ...textResult,
    structuredContent: { item: { message_id: messageId, body } },
    isError: false
  };
  const malformedResult: RelayToolResult = {
    content: [{ type: 'text', text: `malformed-${body}` }]
  };
  const emptyResult: RelayToolResult = { content: [] };
  const errorResult: RelayToolResult = {
    content: [{ type: 'text', text: JSON.stringify({ error: body }) }],
    structuredContent: { error: tokenValue },
    isError: true
  };
  const oversizedText = JSON.stringify({ item: { message_id: messageId } })
    .padEnd(8_193, ' ');
  const oversizedResult: RelayToolResult = {
    content: [{ type: 'text', text: oversizedText }]
  };
  const results = [
    textResult,
    structuredResult,
    bothResult,
    malformedResult,
    emptyResult,
    errorResult,
    oversizedResult
  ];
  const summaries = results.map(summarizeRelayInboxResult);

  assert.deepEqual(summaries[0].contentBlockTypes, ['text']);
  assert.equal(summaries[0].structuredContentExists, false);
  assert.equal(summaries[0].structuredContentItem.type, 'unavailable');
  assert.equal(summaries[0].structuredContentItem.exists, null);
  assert.deepEqual(summaries[0].textJson[0].topLevelKeys, ['item']);
  assert.deepEqual(summaries[0].textJson[0].nestedKeyPaths, [
    'item.message_id',
    'item.body',
    'item.details',
    'item.details.subject'
  ]);
  assert.equal(summaries[0].textJson[0].keysTruncated, false);
  assert.equal(summaries[0].textJson[0].status, 'valid');
  assert.equal(summaries[0].itemMessageIdFound, true);

  assert.equal(summaries[1].contentExists, false);
  assert.equal(summaries[1].structuredContentExists, true);
  assert.deepEqual(summaries[1].structuredContentTopLevelKeys, ['item']);
  assert.equal(summaries[1].itemMessageIdFound, true);

  assert.equal(summaries[2].structuredContentExists, true);
  assert.equal(summaries[2].isError, 'false');
  assert.equal(summaries[2].itemMessageIdFound, true);

  assert.equal(summaries[3].textJson[0].status, 'invalid');
  assert.equal(summaries[3].textJson[0].item.exists, null);
  assert.equal(summaries[3].textJson[0].item.type, 'unavailable');
  assert.equal(summaries[3].itemMessageIdFound, false);
  assert.deepEqual(summaries[4].contentBlockCount, 0);
  assert.deepEqual(summaries[4].contentBlockTypes, []);
  assert.equal(summaries[4].isError, 'absent');
  assert.equal(summaries[5].isError, 'true');
  assert.equal(summaries[5].structuredContentItem.exists, false);
  assert.equal(summaries[5].structuredContentItem.type, 'absent');
  assert.equal(summaries[5].textJson[0].item.exists, false);
  assert.equal(summaries[5].textJson[0].item.type, 'absent');
  assert.equal(summaries[6].textJson[0].status, 'skipped_size_limit');
  assert.equal(summaries[6].textJson[0].item.exists, null);
  assert.equal(summaries[6].textJson[0].item.type, 'unavailable');
  assert.equal(summaries[6].itemMessageIdFound, false);

  const serializedSummaries = JSON.stringify(summaries);
  for (const secretValue of [messageId, body, tokenValue, 'diagnostic-subject-canary']) {
    assert.equal(serializedSummaries.includes(secretValue), false);
  }
  assert.ok(Buffer.byteLength(serializedSummaries, 'utf8') < 8_192);
});

test('inbox diagnostics summarize top-level item metadata in both result locations', () => {
  const summarizeBothLocations = (item: unknown) => {
    const payload = { item };
    return {
      text: summarizeRelayInboxResult({
        content: [{ type: 'text', text: JSON.stringify(payload) }]
      }),
      structured: summarizeRelayInboxResult({ structuredContent: payload })
    };
  };
  const cases = [
    {
      name: 'ordinary object',
      item: {
        name: 'ordinary-name-value-canary',
        message_id: 'message-id-value-canary',
        body: 'message-body-value-canary'
      },
      expected: {
        exists: true,
        type: 'object',
        empty: false,
        fieldNames: ['name', 'message_id', 'body'],
        fieldNamesTruncated: false
      }
    },
    {
      name: 'empty object',
      item: {},
      expected: {
        exists: true,
        type: 'object',
        empty: true,
        fieldNames: [],
        fieldNamesTruncated: false
      }
    },
    {
      name: 'array',
      item: ['array-value-canary'],
      expected: {
        exists: true,
        type: 'array',
        empty: false,
        fieldNames: [],
        fieldNamesTruncated: false
      }
    },
    {
      name: 'empty array',
      item: [],
      expected: {
        exists: true,
        type: 'array',
        empty: true,
        fieldNames: [],
        fieldNamesTruncated: false
      }
    },
    {
      name: 'string',
      item: 'string-secret-value-canary',
      expected: {
        exists: true,
        type: 'string',
        empty: null,
        fieldNames: [],
        fieldNamesTruncated: false
      }
    },
    {
      name: 'number',
      item: 731,
      expected: {
        exists: true,
        type: 'number',
        empty: null,
        fieldNames: [],
        fieldNamesTruncated: false
      }
    },
    {
      name: 'boolean',
      item: false,
      expected: {
        exists: true,
        type: 'boolean',
        empty: null,
        fieldNames: [],
        fieldNamesTruncated: false
      }
    },
    {
      name: 'null',
      item: null,
      expected: {
        exists: true,
        type: 'null',
        empty: null,
        fieldNames: [],
        fieldNamesTruncated: false
      }
    }
  ] as const;
  const serializedDiagnostics: string[] = [];

  for (const itemCase of cases) {
    const summaries = summarizeBothLocations(itemCase.item);
    assert.deepEqual(summaries.text.textJson[0].item, itemCase.expected, itemCase.name);
    assert.deepEqual(
      summaries.structured.structuredContentItem,
      itemCase.expected,
      itemCase.name
    );
    serializedDiagnostics.push(
      JSON.stringify(summaries.text),
      JSON.stringify(summaries.structured)
    );
  }

  const sensitiveItem = {
    privateKey: 'private-key-secret-canary',
    passphrase: 'passphrase-secret-canary',
    cookie: 'cookie-secret-canary',
    client_secret: 'client-secret-canary',
    access_token: 'access-token-canary',
    refresh_token: 'refresh-token-canary',
    signing_key: 'signing-key-canary',
    ordinary: 'ordinary-secret-canary'
  };
  const sensitiveSummaries = summarizeBothLocations(sensitiveItem);
  const sensitiveExpected = {
    exists: true,
    type: 'object',
    empty: false,
    fieldNames: [
      '[redacted]',
      '[redacted]',
      '[redacted]',
      '[redacted]',
      '[redacted]',
      '[redacted]',
      '[redacted]',
      'ordinary'
    ],
    fieldNamesTruncated: false
  };
  assert.deepEqual(sensitiveSummaries.text.textJson[0].item, sensitiveExpected);
  assert.deepEqual(
    sensitiveSummaries.structured.structuredContentItem,
    sensitiveExpected
  );
  serializedDiagnostics.push(
    JSON.stringify(sensitiveSummaries.text),
    JSON.stringify(sensitiveSummaries.structured)
  );

  const wideItem = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `field_${index}`,
      `wide-field-value-${index}-canary`
    ])
  );
  const wideSummaries = summarizeBothLocations(wideItem);
  const wideExpected = {
    exists: true,
    type: 'object',
    empty: false,
    fieldNames: Array.from({ length: 8 }, (_, index) => `field_${index}`),
    fieldNamesTruncated: true
  };
  assert.deepEqual(wideSummaries.text.textJson[0].item, wideExpected);
  assert.deepEqual(wideSummaries.structured.structuredContentItem, wideExpected);
  serializedDiagnostics.push(
    JSON.stringify(wideSummaries.text),
    JSON.stringify(wideSummaries.structured)
  );

  const serialized = serializedDiagnostics.join('');
  for (const canary of [
    'ordinary-name-value-canary',
    'message-id-value-canary',
    'message-body-value-canary',
    'array-value-canary',
    'string-secret-value-canary',
    'private-key-secret-canary',
    'passphrase-secret-canary',
    'cookie-secret-canary',
    'client-secret-canary',
    'access-token-canary',
    'refresh-token-canary',
    'signing-key-canary',
    'ordinary-secret-canary',
    'wide-field-value-11-canary'
  ]) {
    assert.equal(serialized.includes(canary), false);
  }
});

test('inbox diagnostics sanitize arbitrary types and bound untrusted key names', () => {
  const untrustedKey = 'customer-identifier-canary';
  const result: RelayToolResult = {
    content: [{
      type: 'untrusted-block-type-canary',
      text: JSON.stringify({
        [untrustedKey]: {
          api_token: 'untrusted-token-value-canary',
          ordinary: 'untrusted-body-value-canary'
        }
      })
    }],
    structuredContent: {
      [untrustedKey]: 'untrusted-body-value-canary',
      authorization: 'untrusted-auth-value-canary'
    }
  };

  const diagnostics = summarizeRelayInboxResult(result);
  assert.deepEqual(diagnostics.contentBlockTypes, ['other']);
  assert.deepEqual(diagnostics.textJson[0].topLevelKeys, ['[redacted]']);
  assert.deepEqual(diagnostics.textJson[0].nestedKeyPaths, [
    '[redacted].[redacted]',
    '[redacted].ordinary'
  ]);
  assert.deepEqual(diagnostics.structuredContentTopLevelKeys, [
    '[redacted]',
    '[redacted]'
  ]);
  const serialized = JSON.stringify(diagnostics);
  for (const untrustedValue of [
    untrustedKey,
    'untrusted-block-type-canary',
    'untrusted-token-value-canary',
    'untrusted-body-value-canary',
    'untrusted-auth-value-canary'
  ]) {
    assert.equal(serialized.includes(untrustedValue), false);
  }
});

test('inbox diagnostics mark deeply nested array truncation', () => {
  let nestedArrays: unknown = { deepest: 'array-leaf-canary' };
  for (let index = 0; index < 64; index++) {
    nestedArrays = [nestedArrays];
  }

  const arrayDiagnostics = summarizeRelayInboxResult({
    content: [{
      type: 'text',
      text: JSON.stringify({ nested: nestedArrays })
    }]
  });

  assert.equal(arrayDiagnostics.textJson[0].status, 'valid');
  assert.equal(arrayDiagnostics.textJson[0].keysTruncated, true);
});

test('inbox diagnostics bound mixed object and array traversal depth', () => {
  let mixedNesting: unknown = { leaf: 'mixed-leaf-canary' };
  for (let index = 0; index < 32; index++) {
    mixedNesting = [mixedNesting];
  }
  mixedNesting = { branch: mixedNesting };

  let diagnostics: ReturnType<typeof summarizeRelayInboxResult> | undefined;
  assert.doesNotThrow(() => {
    diagnostics = summarizeRelayInboxResult({
      content: [{
        type: 'text',
        text: JSON.stringify({ nested: mixedNesting })
      }]
    });
  });
  assert.ok(diagnostics);
  assert.equal(diagnostics.textJson[0].status, 'valid');
  assert.equal(diagnostics.textJson[0].keysTruncated, true);
});

test('inbox diagnostics redact credential-like names but retain ordinary client keys', () => {
  const sensitiveKeys = [
    'privateKey',
    'passphrase',
    'cookie',
    'client_secret',
    'access_token',
    'refresh_token',
    'signing_key'
  ];
  const values = Object.fromEntries([
    ...sensitiveKeys.map((key) => [key, 'credential-value-canary']),
    ['client', 'ordinary-value-canary']
  ]);
  const diagnostics = summarizeRelayInboxResult({
    content: [{ type: 'text', text: JSON.stringify(values) }],
    structuredContent: values
  });
  const expectedKeys = [...sensitiveKeys.map(() => '[redacted]'), 'client'];
  const authorDiagnostics = summarizeRelayInboxResult({
    content: [{ type: 'text', text: JSON.stringify({ author: 'ordinary-author-value-canary' }) }]
  });

  assert.deepEqual(diagnostics.textJson[0].topLevelKeys, expectedKeys);
  assert.deepEqual(diagnostics.structuredContentTopLevelKeys, expectedKeys);
  assert.deepEqual(authorDiagnostics.textJson[0].topLevelKeys, ['author']);
  const serialized = JSON.stringify(diagnostics);
  for (const sensitiveKey of sensitiveKeys) {
    assert.equal(serialized.includes(sensitiveKey), false);
  }
  assert.equal(serialized.includes('credential-value-canary'), false);
  assert.equal(serialized.includes('ordinary-value-canary'), false);
  assert.equal(serialized.includes('"client"'), true);
  assert.equal(
    JSON.stringify(authorDiagnostics).includes('ordinary-author-value-canary'),
    false
  );
});

test('inbox tool errors log one bounded diagnostic and retain permanent classification', async () => {
  const messageId = 'inbox-error-message-id-canary';
  const body = 'inbox-error-message-body-canary';
  const session = new MockSession();
  session.result = {
    content: [{
      type: 'text',
      text: JSON.stringify({ item: { message_id: messageId, body } })
    }],
    isError: true
  };
  const logs: Array<{
    event: string;
    diagnostics?: import('../src/integrations/relay_client').RelayInboxDiagnostics;
  }> = [];
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    (event, diagnostics) => logs.push({ event, diagnostics }),
    () => session
  );
  await client.connect();

  await assert.rejects(
    client.endpoint_inbox_next(),
    (error: unknown) =>
      error instanceof RelayClientError &&
      error.kind === 'permanent' &&
      error.message === 'Sim Hours Relay poll failed.'
  );

  const pollFailures = logs.filter((entry) => entry.event === 'poll_failed');
  assert.equal(pollFailures.length, 1);
  assert.equal(pollFailures[0].diagnostics?.isError, 'true');
  const serialized = JSON.stringify(pollFailures[0].diagnostics);
  assert.equal(serialized.includes(messageId), false);
  assert.equal(serialized.includes(body), false);
});

test('rejected ACK results log bounded safe diagnostics without exposing response values', async () => {
  const messageId = 'ack-error-message-id-canary';
  const body = 'ack-error-message-body-canary';
  const credential = 'ack-error-credential-canary';
  const secret = 'ack-error-secret-canary';
  const session = new MockSession();
  session.result = {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ message_id: messageId, body, credential })
      },
      { type: 'image', data: secret },
      ...Array.from({ length: 8 }, (_, index) => ({
        type: `unapproved-block-${index}`,
        text: `ack-response-value-${index}-canary`
      }))
    ],
    structuredContent: {
      message_id: messageId,
      body,
      authorization: credential,
      privateKey: secret
    },
    isError: true
  };
  const logs: Array<{
    event: string;
    diagnostics?: import('../src/integrations/relay_client').RelayToolFailureDiagnostics;
  }> = [];
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    (event, _inboxDiagnostics, toolFailureDiagnostics) =>
      logs.push({ event, diagnostics: toolFailureDiagnostics }),
    () => session
  );
  await client.connect();

  await assert.rejects(
    client.endpoint_inbox_ack(messageId),
    (error: unknown) =>
      error instanceof RelayClientError &&
      error.operation === 'ack' &&
      error.kind === 'permanent' &&
      error.message === 'Sim Hours Relay ack failed.'
  );

  const ackFailure = logs.find((entry) => entry.event === 'ack_failed');
  assert.ok(ackFailure?.diagnostics);
  assert.equal(ackFailure.diagnostics.kind, 'tool_failure');
  assert.equal(ackFailure.diagnostics.operation, 'ack');
  assert.equal(ackFailure.diagnostics.isError, 'true');
  assert.equal(ackFailure.diagnostics.sanitizedErrorCode, null);
  assert.equal(ackFailure.diagnostics.contentBlockCount, 8);
  assert.equal(ackFailure.diagnostics.contentBlockCountTruncated, true);
  assert.equal(ackFailure.diagnostics.contentBlockTypesTruncated, true);
  assert.equal(ackFailure.diagnostics.textBlocksTruncated, true);
  assert.equal(ackFailure.diagnostics.textBlocks.length, 8);
  assert.equal(ackFailure.diagnostics.textBlocks[0].format, 'valid_json_object');
  assert.deepEqual(ackFailure.diagnostics.textBlocks[0].topLevelKeys, [
    'message_id',
    'body',
    '[redacted]'
  ]);
  assert.equal(ackFailure.diagnostics.textBlocks[0].utf8ByteLength, ackFailure.diagnostics.textBlocks[0].characterLength);
  assert.ok(
    ackFailure.diagnostics.textBlocks.slice(1).every(({ format }) => format === 'not_text')
  );
  assert.deepEqual(ackFailure.diagnostics.contentBlockTypes, [
    'text',
    'image',
    'other',
    'other',
    'other',
    'other',
    'other',
    'other'
  ]);
  assert.deepEqual(ackFailure.diagnostics.structuredContentTopLevelKeys, [
    'message_id',
    'body',
    '[redacted]',
    '[redacted]'
  ]);
  const serializedLogs = JSON.stringify(logs);
  for (const canary of [
    messageId,
    body,
    credential,
    secret,
    'synthetic-relay-key',
    'ack-response-value-0-canary'
  ]) {
    assert.equal(serializedLogs.includes(canary), false);
  }
});

test('rejected reply results log bounded safe diagnostics without exposing response values', async () => {
  const messageId = 'reply-error-message-id-canary';
  const body = 'reply-error-message-body-canary';
  const secret = 'reply-error-secret-canary';
  const session = new MockSession();
  session.result = {
    content: [{
      type: 'text',
      text: JSON.stringify({ message_id: messageId, body })
    }],
    structuredContent: {
      message_id: messageId,
      privateKey: secret
    },
    isError: true
  };
  const logs: Array<{
    event: string;
    diagnostics?: import('../src/integrations/relay_client').RelayToolFailureDiagnostics;
  }> = [];
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    (event, _inboxDiagnostics, toolFailureDiagnostics) =>
      logs.push({ event, diagnostics: toolFailureDiagnostics }),
    () => session
  );
  await client.connect();

  await assert.rejects(
    client.endpoint_reply(messageId, { output: body }),
    (error: unknown) =>
      error instanceof RelayClientError &&
      error.operation === 'reply' &&
      error.kind === 'permanent' &&
      error.message === 'Sim Hours Relay reply failed.'
  );

  const replyFailure = logs.find((entry) => entry.event === 'reply_failed');
  assert.ok(replyFailure?.diagnostics);
  assert.equal(replyFailure.diagnostics.kind, 'tool_failure');
  assert.equal(replyFailure.diagnostics.operation, 'reply');
  assert.equal(replyFailure.diagnostics.isError, 'true');
  assert.equal(replyFailure.diagnostics.sanitizedErrorCode, null);
  assert.deepEqual(replyFailure.diagnostics.contentBlockTypes, ['text']);
  assert.deepEqual(replyFailure.diagnostics.structuredContentTopLevelKeys, [
    'message_id',
    '[redacted]'
  ]);
  assert.equal(replyFailure.diagnostics.textBlocks.length, 1);
  assert.equal(replyFailure.diagnostics.textBlocks[0].format, 'valid_json_object');
  assert.deepEqual(replyFailure.diagnostics.textBlocks[0].topLevelKeys, [
    'message_id',
    'body'
  ]);
  const serializedLogs = JSON.stringify(logs);
  for (const canary of [messageId, body, secret, 'synthetic-relay-key']) {
    assert.equal(serializedLogs.includes(canary), false);
  }

  session.failure = new Error('synthetic-raw-reply-exception-canary');
  await assert.rejects(
    client.endpoint_reply(messageId, { output: body }),
    (error: unknown) =>
      error instanceof RelayClientError &&
      error.kind === 'permanent' &&
      error.message === 'Sim Hours Relay reply failed.' &&
      !error.message.includes('synthetic-raw-reply-exception-canary')
  );
  assert.equal(
    JSON.stringify(logs).includes('synthetic-raw-reply-exception-canary'),
    false
  );

  session.failure = new TypeError('synthetic-network-failure');
  await assert.rejects(
    client.endpoint_reply(messageId, { output: body }),
    (error: unknown) =>
      error instanceof RelayClientError &&
      error.kind === 'transient' &&
      error.message === 'Sim Hours Relay reply failed.'
  );
});

test('Relay tool failure diagnostics extract only safe bounded JSON error codes', async () => {
  const messageId = 'error-code-message-id-canary';
  const replyBody = 'error-code-reply-body-canary';
  const relayCredential = 'error-code-relay-credential-canary';
  const responseMessage = 'error-code-message-canary';
  const responseBody = 'error-code-response-body-canary';
  const nestedSecret = 'error-code-nested-secret-canary';
  const session = new MockSession();
  const logs: Array<{
    event: string;
    diagnostics: import('../src/integrations/relay_client').RelayToolFailureDiagnostics;
  }> = [];
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    (event, _inboxDiagnostics, diagnostics) => {
      if (diagnostics) logs.push({ event, diagnostics });
    },
    () => session
  );
  await client.connect();

  async function rejectedDiagnostic(text: string) {
    session.result = {
      content: [{ type: 'text', text }],
      isError: true
    };
    await assert.rejects(
      client.endpoint_reply(messageId, { output: replyBody }),
      (error: unknown) =>
        error instanceof RelayClientError &&
        error.kind === 'permanent' &&
        error.message === 'Sim Hours Relay reply failed.'
    );
    const entry = logs.at(-1);
    assert.equal(entry?.event, 'reply_failed');
    assert.ok(entry?.diagnostics);
    return entry.diagnostics;
  }

  const validDiagnostic = await rejectedDiagnostic(JSON.stringify({
    code: 'relay.error:v2_1-TEST',
    message: responseMessage,
    message_id: messageId,
    authorization: relayCredential,
    payload: responseBody,
    nested: { secret: nestedSecret }
  }));
  assert.equal(validDiagnostic.sanitizedErrorCode, 'relay.error:v2_1-TEST');

  const malformedDiagnostic = await rejectedDiagnostic('{"code":"invalid-json"');
  assert.equal(malformedDiagnostic.sanitizedErrorCode, null);

  const nonStringDiagnostic = await rejectedDiagnostic(JSON.stringify({ code: 401 }));
  assert.equal(nonStringDiagnostic.sanitizedErrorCode, null);

  const nestedErrorMessage = 'nested-error-message-canary';
  const nestedCodeDiagnostic = await rejectedDiagnostic(JSON.stringify({
    error: {
      code: 'relay.error:nested-42',
      message: nestedErrorMessage
    },
    message_id: messageId,
    authorization: relayCredential,
    reply: replyBody
  }));
  assert.equal(nestedCodeDiagnostic.sanitizedErrorCode, 'relay.error:nested-42');

  const missingNestedCodeDiagnostic = await rejectedDiagnostic(JSON.stringify({
    error: { message: nestedErrorMessage }
  }));
  assert.equal(missingNestedCodeDiagnostic.sanitizedErrorCode, null);

  const unsafeNestedCodeDiagnostic = await rejectedDiagnostic(JSON.stringify({
    error: { code: 'unsafe nested code' }
  }));
  assert.equal(unsafeNestedCodeDiagnostic.sanitizedErrorCode, null);

  const longCodeDiagnostic = await rejectedDiagnostic(JSON.stringify({
    code: 'a'.repeat(65)
  }));
  assert.equal(longCodeDiagnostic.sanitizedErrorCode, null);

  const unsafeCodeDiagnostic = await rejectedDiagnostic(JSON.stringify({
    code: 'bad code\ncanary'
  }));
  assert.equal(unsafeCodeDiagnostic.sanitizedErrorCode, null);

  const serializedLogs = JSON.stringify(logs);
  for (const canary of [
    messageId,
    replyBody,
    relayCredential,
    responseMessage,
    responseBody,
    nestedSecret,
    nestedErrorMessage,
    'synthetic-relay-key',
    'bad code\ncanary'
  ]) {
    assert.equal(serializedLogs.includes(canary), false);
  }
});

test('Relay tool failure diagnostics classify text formats and sanitize JSON keys', async () => {
  const messageId = 'text-diagnostic-message-id-canary';
  const replyBody = 'text-diagnostic-reply-body-canary';
  const credential = 'text-diagnostic-credential-canary';
  const values = [
    'object-value-canary',
    'text-diagnostic-secret-canary',
    'nested-value-canary',
    'nested-token-canary',
    'deep-value-canary',
    'array-value-canary',
    'scalar-value-canary',
    'plain-text-value-canary',
    'image-value-canary'
  ];
  const session = new MockSession();
  const logs: Array<{
    event: string;
    diagnostics: import('../src/integrations/relay_client').RelayToolFailureDiagnostics;
  }> = [];
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    (event, _inboxDiagnostics, diagnostics) => {
      if (diagnostics) logs.push({ event, diagnostics });
    },
    () => session
  );
  await client.connect();

  async function diagnosticFor(result: RelayToolResult) {
    session.result = result;
    await assert.rejects(
      client.endpoint_reply(messageId, { output: replyBody }),
      (error: unknown) =>
        error instanceof RelayClientError &&
        error.kind === 'permanent' &&
        error.message === 'Sim Hours Relay reply failed.'
    );
    const entry = logs.at(-1);
    assert.equal(entry?.event, 'reply_failed');
    assert.ok(entry?.diagnostics);
    return entry.diagnostics;
  }

  const objectText = JSON.stringify({
    ordinary: values[0],
    authorization: credential,
    message_id: messageId,
    nested: {
      detail: values[2],
      access_token: values[3],
      child: { password: values[4] }
    }
  });
  const objectDiagnostics = await diagnosticFor({
    content: [{ type: 'text', text: objectText }],
    isError: true
  });
  assert.deepEqual(objectDiagnostics.textBlocks[0], {
    blockIndex: 0,
    format: 'valid_json_object',
    characterLength: objectText.length,
    utf8ByteLength: Buffer.byteLength(objectText, 'utf8'),
    topLevelKeys: ['ordinary', '[redacted]', 'message_id', 'nested'],
    nestedKeys: ['detail', '[redacted]', 'child', '[redacted]'],
    keysTruncated: false
  });

  const arrayText = JSON.stringify([values[5]]);
  const arrayDiagnostics = await diagnosticFor({
    content: [{ type: 'text', text: arrayText }],
    isError: true
  });
  assert.equal(arrayDiagnostics.textBlocks[0].format, 'valid_json_array');
  assert.equal(arrayDiagnostics.textBlocks[0].characterLength, arrayText.length);
  assert.equal(
    arrayDiagnostics.textBlocks[0].utf8ByteLength,
    Buffer.byteLength(arrayText, 'utf8')
  );

  const scalarText = JSON.stringify('🧭 scalar-value-canary');
  const scalarDiagnostics = await diagnosticFor({
    content: [{ type: 'text', text: scalarText }],
    isError: true
  });
  assert.equal(scalarDiagnostics.textBlocks[0].format, 'valid_json_scalar');
  assert.notEqual(
    scalarDiagnostics.textBlocks[0].characterLength,
    scalarDiagnostics.textBlocks[0].utf8ByteLength
  );

  const plainTextDiagnostics = await diagnosticFor({
    content: [{ type: 'text', text: values[7] }],
    isError: true
  });
  assert.equal(plainTextDiagnostics.textBlocks[0].format, 'invalid_json');

  const nonTextDiagnostics = await diagnosticFor({
    content: [{ type: 'image', data: values[8] }],
    isError: true
  });
  assert.equal(nonTextDiagnostics.textBlocks[0].format, 'not_text');

  const absentDiagnostics = await diagnosticFor({ isError: true });
  assert.equal(absentDiagnostics.contentExists, false);
  assert.deepEqual(absentDiagnostics.textBlocks, [{
    blockIndex: null,
    format: 'absent',
    characterLength: null,
    utf8ByteLength: null,
    topLevelKeys: [],
    nestedKeys: [],
    keysTruncated: false
  }]);

  const serializedLogs = JSON.stringify(logs);
  for (const canary of [
    messageId,
    replyBody,
    credential,
    'synthetic-relay-key',
    ...values,
    'scalar-value-canary',
    '🧭 scalar-value-canary'
  ]) {
    assert.equal(serializedLogs.includes(canary), false);
  }
});

test('Relay tool failure text diagnostics enforce size, block, depth, and key limits', async () => {
  const messageId = 'text-limit-message-id-canary';
  const replyBody = 'text-limit-reply-body-canary';
  const session = new MockSession();
  const logs: Array<{
    event: string;
    diagnostics: import('../src/integrations/relay_client').RelayToolFailureDiagnostics;
  }> = [];
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    (event, _inboxDiagnostics, diagnostics) => {
      if (diagnostics) logs.push({ event, diagnostics });
    },
    () => session
  );
  await client.connect();

  async function diagnosticFor(result: RelayToolResult) {
    session.result = result;
    await assert.rejects(
      client.endpoint_reply(messageId, { output: replyBody }),
      (error: unknown) =>
        error instanceof RelayClientError &&
        error.kind === 'permanent' &&
        error.message === 'Sim Hours Relay reply failed.'
    );
    const entry = logs.at(-1);
    assert.equal(entry?.event, 'reply_failed');
    assert.ok(entry?.diagnostics);
    return entry.diagnostics;
  }

  const oversizedCode = 'oversize-code-canary';
  const oversizedText = JSON.stringify({
    code: oversizedCode,
    payload: 'oversized-response-value-canary'.repeat(300)
  });
  const oversizedDiagnostics = await diagnosticFor({
    content: [{ type: 'text', text: oversizedText }],
    isError: true
  });
  assert.equal(oversizedDiagnostics.sanitizedErrorCode, null);
  assert.equal(oversizedDiagnostics.textBlocks[0].format, 'skipped_size_limit');
  assert.equal(oversizedDiagnostics.textBlocks[0].characterLength, oversizedText.length);
  assert.equal(oversizedDiagnostics.textBlocks[0].utf8ByteLength, null);

  const excessiveBlocks = Array.from({ length: 10 }, (_, index) => ({
    type: 'text',
    text: JSON.stringify(
      index === 4
        ? { code: 'fifth-text-block-code-canary', body: `block-value-${index}-canary` }
        : { body: `block-value-${index}-canary` }
    )
  }));
  const excessiveBlockDiagnostics = await diagnosticFor({
    content: excessiveBlocks,
    isError: true
  });
  assert.equal(excessiveBlockDiagnostics.sanitizedErrorCode, null);
  assert.equal(excessiveBlockDiagnostics.contentBlockCount, 8);
  assert.equal(excessiveBlockDiagnostics.contentBlockCountTruncated, true);
  assert.equal(excessiveBlockDiagnostics.contentBlockTypes.length, 8);
  assert.equal(excessiveBlockDiagnostics.textBlocks.length, 4);
  assert.equal(excessiveBlockDiagnostics.textBlocksTruncated, true);

  const deepText = JSON.stringify({
    root: { level: { next: { deepest: 'deepest-response-value-canary' } } }
  });
  const deepDiagnostics = await diagnosticFor({
    content: [{ type: 'text', text: deepText }],
    isError: true
  });
  assert.deepEqual(deepDiagnostics.textBlocks[0].topLevelKeys, ['root']);
  assert.deepEqual(deepDiagnostics.textBlocks[0].nestedKeys, ['level', 'next']);
  assert.equal(deepDiagnostics.textBlocks[0].keysTruncated, true);

  const wideObject = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `field_${index}`,
      `wide-response-value-${index}-canary`
    ])
  );
  const wideDiagnostics = await diagnosticFor({
    content: [{ type: 'text', text: JSON.stringify(wideObject) }],
    isError: true
  });
  const wideTextDiagnostic = wideDiagnostics.textBlocks[0];
  assert.equal(wideTextDiagnostic.topLevelKeys.length, 8);
  assert.equal(wideTextDiagnostic.nestedKeys.length, 0);
  assert.equal(wideTextDiagnostic.keysTruncated, true);
  assert.ok(
    [...wideTextDiagnostic.topLevelKeys, ...wideTextDiagnostic.nestedKeys]
      .every((key) => key.length <= 32)
  );

  const serializedLogs = JSON.stringify(logs);
  for (const canary of [
    messageId,
    replyBody,
    'synthetic-relay-key',
    oversizedCode,
    'oversized-response-value-canary',
    'fifth-text-block-code-canary',
    'block-value-9-canary',
    'deepest-response-value-canary',
    'wide-response-value-11-canary'
  ]) {
    assert.equal(serializedLogs.includes(canary), false);
  }
});

test('Relay client sanitizes MCP failures and rejects ambiguous replies', async () => {
  const events: string[] = [];
  const session = new MockSession();
  const client = new RelayClient(
    'https://relay.example/mcp',
    'synthetic-relay-key',
    (event) => events.push(event),
    () => session
  );
  await client.connect();

  await assert.rejects(
    client.endpoint_reply('synthetic-message-id', {
      output: 'one',
      error: 'two'
    } as { output: unknown }),
    /exactly one/
  );

  session.failure = new Error('synthetic-raw-secret-from-MCP');
  await assert.rejects(
    client.endpoint_inbox_next(),
    (error: unknown) => {
      assert.ok(error instanceof RelayClientError);
      assert.equal(error.message, 'Sim Hours Relay poll failed.');
      assert.equal(error.message.includes('synthetic-raw-secret-from-MCP'), false);
      assert.equal(error.kind, 'permanent');
      return true;
    }
  );
  assert.deepEqual(events, ['connected', 'poll_failed']);

  session.failure = new TypeError('synthetic-network-failure');
  await assert.rejects(
    client.endpoint_inbox_next(),
    (error: unknown) => error instanceof RelayClientError && error.kind === 'transient'
  );
});
