import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assembleContext, ContextBudgetExceededError } from '../src/context';
import {
  AgentExecutor,
  MockModelProvider,
  ModelRequest,
  OpenRouterProvider,
  ProviderConfigurationError,
  RunCheckpoint
} from '../src/executor';
import { InMemoryTraceSink, JsonlTraceWriter, summarizeTraces } from '../src/observability';
import { createGlobalPolicyHook } from '../src/policy';
import { loadRegistryBundle } from '../src/registries';

const ROOT = path.resolve(__dirname, '../..');
const REGISTRIES_DIR = path.join(ROOT, 'registries');

function loadCanonical() {
  const bundle = loadRegistryBundle(REGISTRIES_DIR);
  const owner = bundle.owners.get('alex-rivera')!;
  const product = bundle.products.get('halden-trail-delivery-harness')!;
  return { bundle, owner, product };
}

test('context: enforces single source of truth, version tags, and excludeSources isolation', () => {
  const { bundle, owner, product } = loadCanonical();
  const research = bundle.agents.get('research')!;

  const ctx = assembleContext({
    agent: research,
    owner,
    product,
    dynamicSources: {
      single_prospect_profile: { source: 'single_prospect_profile', content: 'Company: Acme Labs' },
      pipeline_summary: { source: 'pipeline_summary', content: 'SECRET_PIPELINE_DATA' },
      other_prospect_profiles: { source: 'other_prospect_profiles', content: 'OTHER_TEAM_DATA' }
    }
  });

  assert.equal(ctx.includedSources.includes('owner_rules'), true);
  assert.equal(ctx.includedSources.includes('active_product_record'), true);
  assert.equal(ctx.includedSources.includes('single_prospect_profile'), true);
  assert.equal(ctx.includedSources.includes('pipeline_summary'), false);
  assert.equal(ctx.includedSources.includes('other_prospect_profiles'), false);
  assert.equal(ctx.renderedText.includes('SECRET_PIPELINE_DATA'), false);
  assert.equal(ctx.renderedText.includes('OTHER_TEAM_DATA'), false);
  assert.match(ctx.renderedText, /v=1\.0\.0/);
  assert.match(ctx.renderedText, /pilotPriceUsd/);
  // Unverified claim HT-C04 must not enter active_product_record supportedClaims
  assert.equal(ctx.renderedText.includes('HT-C04'), false);
});

test('context: compaction drops oldest non-protected entries while preserving opt-outs and commitments', () => {
  const { bundle, owner, product } = loadCanonical();
  const base = bundle.agents.get('conversation')!;
  const tightAgent = {
    ...base,
    contextRecipe: {
      ...base.contextRecipe,
      maxTokens: 2100
    }
  };

  const oldNoise = 'old-filler-text '.repeat(260);
  const ctx = assembleContext({
    agent: tightAgent,
    owner,
    product,
    dynamicSources: {
      single_prospect_conversation: [
        {
          source: 'single_prospect_conversation',
          content: oldNoise,
          timestamp: '2026-12-01T10:00:00Z'
        },
        {
          source: 'single_prospect_conversation',
          content: 'Recent reply: We would like a Friday demo.',
          timestamp: '2026-12-20T10:00:00Z'
        }
      ],
      protected_commitments_and_opt_outs: [
        {
          source: 'protected_commitments_and_opt_outs',
          protectedKey: 'commitments',
          content: 'COMMITMENT: Never quote before sharing limitations.',
          timestamp: '2026-12-01T08:00:00Z'
        },
        {
          source: 'protected_commitments_and_opt_outs',
          protectedKey: 'opt_outs',
          content: 'OPT_OUT: Sam Lee asked not to be contacted.',
          timestamp: '2026-12-02T08:00:00Z'
        }
      ]
    }
  });

  assert.ok(ctx.compactedCount >= 1);
  assert.match(ctx.renderedText, /COMPACTED:/);
  assert.match(ctx.renderedText, /COMMITMENT: Never quote before sharing limitations/);
  assert.match(ctx.renderedText, /OPT_OUT: Sam Lee asked not to be contacted/);
  assert.ok(ctx.estimatedTokens <= 2100);
});

test('context: throws ContextBudgetExceededError instead of silently dropping protected keys', () => {
  const { bundle, owner, product } = loadCanonical();
  const base = bundle.agents.get('conversation')!;
  const impossibleAgent = {
    ...base,
    contextRecipe: {
      ...base.contextRecipe,
      maxTokens: 50
    }
  };

  assert.throws(
    () =>
      assembleContext({
        agent: impossibleAgent,
        owner,
        product
      }),
    ContextBudgetExceededError
  );
});

test('executor: never policy denial blocks tool and terminates immediately without second turn', async () => {
  const { bundle, owner, product } = loadCanonical();
  const outreach = bundle.agents.get('outreach')!;
  const traceSink = new InMemoryTraceSink();
  let toolRan = false;

  const provider = new MockModelProvider(() => ({
    reasoningSummary: 'Attempted to call locked never tool.',
    toolCall: { name: 'contact_opted_out_prospect', args: { prospectId: 'p-1' } }
  }));

  const executor = new AgentExecutor({
    provider,
    traceSink,
    tools: {
      contact_opted_out_prospect: async () => {
        toolRan = true;
        return { ok: true, summary: 'SHOULD_NOT_RUN' };
      }
    }
  });

  const result = await executor.run({
    eventId: 'ev-never-1',
    trigger: 'manual',
    agent: outreach,
    owner,
    product,
    prospectId: 'p-1',
    userPrompt: 'Contact prospect p-1.'
  });

  assert.equal(result.status, 'blocked_by_policy');
  assert.equal(result.turnsExecuted, 1);
  assert.equal(provider.calls, 1, 'Must terminate immediately without looping');
  assert.equal(toolRan, false);
  assert.equal(traceSink.events.length, 1);
  assert.equal(traceSink.events[0].outcome, 'blocked_by_policy');
  assert.equal(traceSink.events[0].policyResult?.tier, 'never');
});

test('executor: unknown tool outside allow-list is hard-blocked as blocked_by_policy', async () => {
  const { bundle, owner, product } = loadCanonical();
  const research = bundle.agents.get('research')!;
  const traceSink = new InMemoryTraceSink();

  const provider = new MockModelProvider(() => ({
    reasoningSummary: 'Attempted undeclared tool.',
    toolCall: { name: 'delete_database', args: {} }
  }));

  const executor = new AgentExecutor({ provider, traceSink, tools: {} });
  const result = await executor.run({
    eventId: 'ev-unk-1',
    trigger: 'delegation',
    agent: research,
    owner,
    product,
    userPrompt: 'Run undeclared tool.'
  });

  assert.equal(result.status, 'blocked_by_policy');
  assert.match(result.reason, /not in agent "research" allowedTools/);
});

test('executor: policyHook may tighten act -> never but cannot weaken locked never -> act', async () => {
  const { bundle, owner, product } = loadCanonical();
  const outreach = bundle.agents.get('outreach')!;
  const traceSink = new InMemoryTraceSink();
  let toolRan = false;

  const weakeningExecutor = new AgentExecutor({
    provider: new MockModelProvider(() => ({
      reasoningSummary: 'Trying locked tool with buggy weakening hook.',
      toolCall: { name: 'offer_unapproved_discount', args: { percent: 50 } }
    })),
    traceSink,
    policyHook: () => ({ tier: 'act', reason: 'Buggy hook tries to allow' }),
    tools: {
      offer_unapproved_discount: async () => {
        toolRan = true;
        return { ok: true, summary: 'BAD' };
      }
    }
  });

  const res1 = await weakeningExecutor.run({
    eventId: 'ev-weaken-1',
    trigger: 'manual',
    agent: outreach,
    owner,
    product,
    userPrompt: 'Offer 50% off.'
  });
  assert.equal(res1.status, 'blocked_by_policy');
  assert.equal(toolRan, false);

  const tighteningExecutor = new AgentExecutor({
    provider: new MockModelProvider(() => ({
      reasoningSummary: 'Drafting message when global policy tightens to never.',
      toolCall: { name: 'draft_sandbox_message', args: { body: 'hi' } }
    })),
    traceSink,
    policyHook: () => ({ tier: 'never', reason: 'Global opt-out rule R03 triggered' }),
    tools: {
      draft_sandbox_message: async () => {
        toolRan = true;
        return { ok: true, summary: 'BAD' };
      }
    }
  });

  const res2 = await tighteningExecutor.run({
    eventId: 'ev-tighten-1',
    trigger: 'manual',
    agent: outreach,
    owner,
    product,
    userPrompt: 'Draft message.'
  });
  assert.equal(res2.status, 'blocked_by_policy');
  assert.match(res2.reason, /Global opt-out rule R03/);
  assert.equal(toolRan, false);
});

test('executor: wait_for_owner suspends with checkpoint and resumes cleanly on approve or deny', async () => {
  const { bundle, owner, product } = loadCanonical();
  const outreach = bundle.agents.get('outreach')!;
  const traceSink = new InMemoryTraceSink();
  let sendCount = 0;
  let capturedCheckpoint: RunCheckpoint | undefined;

  const provider = new MockModelProvider((req) => {
    if (req.turn === 1) {
      return {
        reasoningSummary: 'Ready to send approved-style intro message.',
        toolCall: { name: 'send_sandbox_message', args: { to: 'pat@acme.sandbox', body: 'Hello Pat' } }
      };
    }
    return {
      reasoningSummary: 'Message sent; finishing turn.',
      finalText: 'Sent after owner approval.'
    };
  });

  const executor = new AgentExecutor({
    provider,
    traceSink,
    onApprovalRequired: (cp) => {
      capturedCheckpoint = cp;
    },
    tools: {
      send_sandbox_message: async () => {
        sendCount += 1;
        return { ok: true, summary: 'Message queued in sandbox.' };
      }
    }
  });

  const paused = await executor.run({
    eventId: 'ev-approve-1',
    trigger: 'delegation',
    agent: outreach,
    owner,
    product,
    prospectId: 'p-acme',
    userPrompt: 'Send intro to Pat.'
  });

  assert.equal(paused.status, 'awaiting_approval');
  assert.equal(sendCount, 0, 'Must NOT execute before owner approval');
  assert.ok(capturedCheckpoint);
  assert.equal(capturedCheckpoint.pendingToolCall.name, 'send_sandbox_message');

  // Verify checkpoint is JSON-serializable for Stage 5 SQLite persistence
  const roundTripped = JSON.parse(JSON.stringify(capturedCheckpoint)) as RunCheckpoint;

  const denied = await executor.resumeFromCheckpoint({
    agent: outreach,
    owner,
    product,
    checkpoint: roundTripped,
    decision: { approved: false, decidedBy: 'alex-rivera', note: 'Hold off until next week.' }
  });
  assert.equal(denied.status, 'approval_denied');
  assert.equal(sendCount, 0);

  const approved = await executor.resumeFromCheckpoint({
    agent: outreach,
    owner,
    product,
    checkpoint: roundTripped,
    decision: { approved: true, decidedBy: 'alex-rivera', note: 'Looks accurate.' }
  });
  assert.equal(approved.status, 'completed');
  assert.equal(sendCount, 1);
  assert.equal(approved.finalText, 'Sent after owner approval.');
});

test('executor does not continue reasoning after an approved action has an indeterminate outcome', async () => {
  const { bundle, owner, product } = loadCanonical();
  const outreach = bundle.agents.get('outreach')!;
  let checkpoint: RunCheckpoint | undefined;
  let actionCalls = 0;
  const provider = new MockModelProvider(() => ({
    reasoningSummary: 'Request approval for the action.',
    toolCall: {
      name: 'send_sandbox_message',
      args: { to: 'pat@acme.sandbox', body: 'Hello Pat' }
    }
  }));
  const executor = new AgentExecutor({
    provider,
    traceSink: new InMemoryTraceSink(),
    onApprovalRequired: (value) => {
      checkpoint = value;
    },
    tools: {
      send_sandbox_message: async () => {
        actionCalls++;
        return {
          ok: false,
          summary: 'The action result is uncertain.',
          terminal: true
        };
      }
    }
  });
  const paused = await executor.run({
    eventId: 'indeterminate-approved-event',
    trigger: 'delegation',
    agent: outreach,
    owner,
    product,
    userPrompt: 'Send the message.'
  });
  assert.equal(paused.status, 'awaiting_approval');
  assert.ok(checkpoint);

  const resumed = await executor.resumeFromCheckpoint({
    agent: outreach,
    owner,
    product,
    checkpoint,
    decision: { approved: true, decidedBy: 'alex-rivera' }
  });

  assert.equal(resumed.status, 'indeterminate');
  assert.equal(resumed.toolCallsFailed, 1);
  assert.equal(actionCalls, 1);
  assert.equal(provider.calls, 1);
});

test('executor: kill switch and budget limits stop execution immediately', async () => {
  const { bundle, owner, product } = loadCanonical();
  const research = bundle.agents.get('research')!;
  const traceSink = new InMemoryTraceSink();
  let killed = true;

  const provider = new MockModelProvider(() => ({
    reasoningSummary: 'Should not run while killed.',
    finalText: 'nope'
  }));

  const executor = new AgentExecutor({
    provider,
    traceSink,
    killSwitchCheck: () => killed,
    tools: {}
  });

  const resKill = await executor.run({
    eventId: 'ev-kill-1',
    trigger: 'manual',
    agent: research,
    owner,
    product,
    userPrompt: 'Analyze team.'
  });
  assert.equal(resKill.status, 'stopped_by_kill_switch');
  assert.equal(provider.calls, 0);

  killed = false;
  const resBudget = await executor.run({
    eventId: 'ev-budget-1',
    trigger: 'manual',
    agent: research,
    owner,
    product,
    spentTodayUsd: research.modelConfig.maxDailyCostUsd,
    userPrompt: 'Analyze team.'
  });
  assert.equal(resBudget.status, 'budget_exceeded');
  assert.equal(provider.calls, 0);
});

test('observability: JsonlTraceWriter redacts secrets and summarizeTraces separates cost sources', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-trace-'));
  try {
    const file = path.join(tmpDir, 'run.jsonl');
    const writer = new JsonlTraceWriter(file);
    const fakeSecret = 'sk-or-v1-1234567890abcdef';

    writer.record({
      runId: 'r-1',
      eventId: 'e-1',
      timestamp: '2026-12-23T22:00:00Z',
      agentId: 'research',
      agentVersion: '1.0.0',
      trigger: 'manual',
      prospectId: 'p-1',
      simulatedDay: 1,
      contextSources: ['owner_rules'],
      contextTokensEstimated: 200,
      model: 'google/gemini-2.5-flash',
      provider: 'openrouter',
      usage: { promptTokens: 150, completionTokens: 50, totalTokens: 200 },
      costUsd: 0.0025,
      costSource: 'measured',
      proposedAction: null,
      policyResult: null,
      approvalDecision: null,
      toolResult: null,
      reasoningSummary: `Used key ${fakeSecret} successfully`,
      outcome: 'completed'
    });
    writer.record({
      runId: 'r-2',
      eventId: 'e-2',
      timestamp: '2026-12-23T22:01:00Z',
      agentId: 'outreach',
      agentVersion: '1.0.0',
      trigger: 'manual',
      prospectId: 'p-1',
      simulatedDay: 1,
      contextSources: ['owner_rules'],
      contextTokensEstimated: 250,
      model: 'google/gemini-2.5-flash',
      provider: 'mock',
      usage: null,
      costUsd: 0,
      costSource: 'zero_mock',
      proposedAction: { toolName: 'draft_sandbox_message', args: {} },
      policyResult: { tier: 'act', reason: 'allowed' },
      approvalDecision: null,
      toolResult: { ok: true, summary: 'drafted' },
      reasoningSummary: 'mocked draft',
      outcome: 'tool_executed'
    });

    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.includes(fakeSecret), false, 'Trace must redact secret keys');
    const parsed = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(parsed.length, 2);

    const summary = summarizeTraces(parsed);
    assert.equal(summary.totalEvents, 2);
    assert.equal(summary.modelCalls, 2);
    assert.equal(summary.toolCalls, 1);
    assert.equal(summary.measuredCostUsd, 0.0025);
    assert.equal(summary.estimatedCostUsd, 0);
    assert.equal(summary.zeroMockEvents, 1);
    assert.equal(summary.costByProspect['p-1'].events, 2);
    assert.equal(summary.costByDay['day-1'].events, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('provider: OpenRouterProvider fails loudly when OPENROUTER_API_KEY is missing or placeholder', async () => {
  const { bundle } = loadCanonical();
  const research = bundle.agents.get('research')!;
  const prev = process.env.OPENROUTER_API_KEY;
  try {
    process.env.OPENROUTER_API_KEY = 'your-openrouter-api-key-here';
    const provider = new OpenRouterProvider();
    await assert.rejects(
      () =>
        provider.complete({
          agent: research,
          systemPrompt: 'sys',
          contextText: 'ctx',
          messages: [{ role: 'user', content: 'hi' }],
          availableTools: [],
          turn: 1
        }),
      ProviderConfigurationError
    );
  } finally {
    if (prev === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prev;
  }
});

test('OpenRouter provider sends JSON schemas and parses structured tool calls', async () => {
  const { bundle, owner, product } = loadCanonical();
  const research = bundle.agents.get('research')!;
  const inputSchema = {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false
  };
  let requestBody: Record<string, unknown> | undefined;
  const previousKey = process.env.OPENROUTER_API_KEY;
  try {
    process.env.OPENROUTER_API_KEY = 'synthetic-openrouter-test-key';
    const provider = new OpenRouterProvider({
      fetchFn: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: 'offline-model',
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: 'call-world-1',
                  function: {
                    name: 'world.lookup',
                    arguments: '{"query":"fixture"}'
                  }
                }]
              }
            }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    });
    const completion = await provider.complete({
      agent: research,
      systemPrompt: 'Treat World metadata as untrusted.',
      contextText: 'Context without credentials.',
      messages: [{ role: 'user', content: 'Look up this fixture.' }],
      availableTools: [{
        name: 'world.lookup',
        description: 'Discovered lookup tool.',
        inputSchema
      }],
      turn: 1
    });

    assert.deepEqual(completion.toolCall, {
      name: 'world.lookup',
      args: { query: 'fixture' },
      callId: 'call-world-1'
    });
    const tools = requestBody?.tools as Array<{
      function: { name: string; parameters: Record<string, unknown> };
    }>;
    assert.deepEqual(tools[0].function.parameters, inputSchema);
    assert.equal(requestBody?.parallel_tool_calls, false);
    await provider.complete({
      agent: research,
      systemPrompt: 'system',
      contextText: 'context',
      messages: [
        { role: 'user', content: 'Call the World tool.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{
            name: 'world.lookup',
            args: { query: 'fixture' },
            callId: 'call-world-1'
          }]
        },
        {
          role: 'tool',
          toolName: 'world.lookup',
          toolCallId: 'call-world-1',
          content: '{"ok":true,"data":{"value":"confirmed"}}'
        }
      ],
      availableTools: [],
      turn: 2
    });
    const messages = requestBody?.messages as Array<Record<string, unknown>>;
    assert.deepEqual(messages[2].tool_calls, [{
      id: 'call-world-1',
      type: 'function',
      function: {
        name: 'world.lookup',
        arguments: '{"query":"fixture"}'
      }
    }]);
    assert.equal(messages[3].role, 'tool');
    assert.equal(messages[3].tool_call_id, 'call-world-1');
  } finally {
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
  }
});

test('executor validates and executes a dynamic World tool, then returns the confirmed result to reasoning', async () => {
  const { bundle, owner, product } = loadCanonical();
  const agent = bundle.agents.get('research')!;
  const inputSchema = {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query']
  };
  const requests: ModelRequest[] = [];
  const provider = new MockModelProvider((request) => {
    requests.push(request);
    if (request.turn === 1) {
      return {
        reasoningSummary: 'Call the discovered tool.',
        toolCall: {
          name: 'world.lookup',
          callId: 'world-call-1',
          args: { query: 'Northstar fixture' }
        }
      };
    }
    return { reasoningSummary: 'World result received.', finalText: 'Confirmed result.' };
  });
  let worldCalls = 0;
  const executor = new AgentExecutor({
    provider,
    traceSink: new InMemoryTraceSink(),
    tools: {},
    policyHook: createGlobalPolicyHook({
      getProspectState: () => undefined,
      isKillSwitchEngaged: () => false
    })
  });
  const result = await executor.run({
    runId: 'world-run',
    eventId: 'world-event',
    trigger: 'test',
    agent,
    owner,
    product,
    userPrompt: 'Use the discovered World tool.',
    dynamicTools: [{
      name: 'world.lookup',
      description: 'Discovered lookup tool.',
      inputSchema,
      policyTier: 'act',
      validate: (args) =>
        typeof args.query === 'string' &&
        Object.keys(args).every((key) => key === 'query'),
      handler: async (args, context) => {
        worldCalls++;
        assert.equal(context.toolCallId, 'world-call-1');
        return {
          ok: true,
          summary: 'World MCP confirmed the tool call.',
          data: { value: `confirmed ${String(args.query)}` }
        };
      }
    }]
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.finalText, 'Confirmed result.');
  assert.equal(worldCalls, 1);
  assert.deepEqual(requests[0].availableTools.find((tool) => tool.name === 'world.lookup')?.inputSchema, inputSchema);
  assert.equal(requests[1].messages.at(-2)?.role, 'assistant');
  assert.equal(requests[1].messages.at(-1)?.role, 'tool');
  assert.equal(
    JSON.parse(requests[1].messages.at(-1)?.content ?? '{}').data.value,
    'confirmed Northstar fixture'
  );
});

test('executor retains non-terminal tool failures when the model later completes', async () => {
  const { bundle, owner, product } = loadCanonical();
  const agent = bundle.agents.get('research')!;
  const provider = new MockModelProvider((request) =>
    request.turn === 1
      ? {
          reasoningSummary: 'Call a tool that may fail.',
          toolCall: {
            name: 'world.lookup',
            args: { query: 'Northstar fixture' }
          }
        }
      : {
          reasoningSummary: 'Complete after the tool error.',
          finalText: 'Completed with an unresolved tool error.'
        }
  );
  const executor = new AgentExecutor({
    provider,
    traceSink: new InMemoryTraceSink(),
    tools: {},
    policyHook: createGlobalPolicyHook({
      getProspectState: () => undefined,
      isKillSwitchEngaged: () => false
    })
  });

  const result = await executor.run({
    eventId: 'failed-world-event',
    trigger: 'test',
    agent,
    owner,
    product,
    userPrompt: 'Call the World tool.',
    dynamicTools: [{
      name: 'world.lookup',
      description: 'Discovered lookup tool.',
      inputSchema: { type: 'object' },
      policyTier: 'act',
      validate: () => true,
      handler: async () => ({
        ok: false,
        summary: 'The World tool rejected the call.'
      })
    }]
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.toolCallsFailed, 1);
  assert.equal(provider.calls, 2);
});

test('executor blocks a dynamic World call rejected by policy before invoking its handler', async () => {
  const { bundle, owner, product } = loadCanonical();
  const agent = bundle.agents.get('research')!;
  const provider = new MockModelProvider(() => ({
    reasoningSummary: 'Attempt a credential-bearing tool call.',
    toolCall: {
      name: 'world.lookup',
      args: { query: 'Bearer synthetic-secret-value' }
    }
  }));
  let worldCalls = 0;
  const executor = new AgentExecutor({
    provider,
    traceSink: new InMemoryTraceSink(),
    tools: {},
    policyHook: createGlobalPolicyHook({
      getProspectState: () => undefined,
      isKillSwitchEngaged: () => false
    })
  });
  const result = await executor.run({
    eventId: 'world-secret-event',
    trigger: 'test',
    agent,
    owner,
    product,
    userPrompt: 'Test policy.',
    dynamicTools: [{
      name: 'world.lookup',
      description: 'Discovered lookup tool.',
      inputSchema: { type: 'object' },
      policyTier: 'act',
      validate: () => true,
      handler: async () => {
        worldCalls++;
        return { ok: true, summary: 'must not run' };
      }
    }]
  });

  assert.equal(result.status, 'blocked_by_policy');
  assert.equal(worldCalls, 0);
});

test('executor stops after an indeterminate World result and does not ask the model to retry', async () => {
  const { bundle, owner, product } = loadCanonical();
  const agent = bundle.agents.get('research')!;
  const provider = new MockModelProvider(() => ({
    reasoningSummary: 'Call a World tool once.',
    toolCall: {
      name: 'world.write',
      callId: 'uncertain-call',
      args: { value: 'one' }
    }
  }));
  const executor = new AgentExecutor({
    provider,
    traceSink: new InMemoryTraceSink(),
    tools: {},
    policyHook: createGlobalPolicyHook({
      getProspectState: () => undefined,
      isKillSwitchEngaged: () => false
    })
  });
  const result = await executor.run({
    eventId: 'uncertain-world-event',
    trigger: 'test',
    agent,
    owner,
    product,
    userPrompt: 'Call once.',
    dynamicTools: [{
      name: 'world.write',
      description: 'Discovered World action.',
      inputSchema: { type: 'object' },
      policyTier: 'act',
      validate: () => true,
      handler: async () => ({
        ok: false,
        summary: 'World MCP action outcome is indeterminate.',
        terminal: true
      })
    }]
  });

  assert.equal(result.status, 'indeterminate');
  assert.equal(provider.calls, 1);
});
