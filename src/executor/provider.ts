import { CostSource, TokenUsage } from '../observability';
import { PolicyTier, ResolvedAgentRecord } from '../registries';

export interface ProposedToolCall {
  name: string;
  args: Record<string, unknown>;
  callId?: string;
}

export interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolName?: string;
  toolCallId?: string;
  toolCalls?: ProposedToolCall[];
}

export interface AvailableModelTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface DynamicAgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  policyTier: PolicyTier;
  validate(args: Record<string, unknown>): boolean;
  handler: (
    args: Record<string, unknown>,
    context: {
      runId: string;
      eventId: string;
      toolCallId?: string;
      agent: ResolvedAgentRecord;
    }
  ) => Promise<{ ok: boolean; summary: string; data?: unknown; terminal?: boolean }>;
}

export interface ModelRequest {
  agent: ResolvedAgentRecord;
  systemPrompt: string;
  contextText: string;
  messages: ConversationMessage[];
  availableTools: AvailableModelTool[];
  turn: number;
}

export interface ModelCompletion {
  provider: 'mock' | 'openrouter';
  model: string;
  reasoningSummary: string;
  finalText?: string;
  toolCall?: ProposedToolCall;
  usage: TokenUsage | null;
  costUsd: number | null;
  costSource: CostSource;
}

export interface ModelProvider {
  readonly name: 'mock' | 'openrouter';
  complete(request: ModelRequest): Promise<ModelCompletion>;
}

export type MockDecisionHandler = (request: ModelRequest) => Omit<
  ModelCompletion,
  'provider' | 'model' | 'usage' | 'costUsd' | 'costSource'
> & {
  usage?: TokenUsage | null;
  costUsd?: number | null;
  costSource?: CostSource;
};

/**
 * Deterministic mock model provider for offline tests and replay.
 * Requires no API key and records zero_mock cost by default.
 */
export class MockModelProvider implements ModelProvider {
  public readonly name = 'mock' as const;
  private callIndex = 0;

  constructor(private readonly handler: MockDecisionHandler) {}

  async complete(request: ModelRequest): Promise<ModelCompletion> {
    this.callIndex += 1;
    const out = this.handler(request);
    return {
      provider: 'mock',
      model: request.agent.modelConfig.model,
      reasoningSummary: out.reasoningSummary,
      finalText: out.finalText,
      toolCall: out.toolCall,
      usage: out.usage ?? null,
      costUsd: out.costUsd ?? 0,
      costSource: out.costSource ?? 'zero_mock'
    };
  }

  get calls(): number {
    return this.callIndex;
  }
}

export class ProviderConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderConfigurationError';
  }
}

/**
 * OpenRouter HTTP provider adapter (OpenAI-compatible chat completions API).
 * Reads OPENROUTER_API_KEY only at call time and NEVER logs or persists the key.
 */
export class OpenRouterProvider implements ModelProvider {
  public readonly name = 'openrouter' as const;

  constructor(
    private readonly options: {
      baseUrl?: string;
      apiKeyEnvVar?: string;
      fetchFn?: typeof fetch;
    } = {}
  ) {}

  private resolveApiKey(): string {
    const envName = this.options.apiKeyEnvVar || 'OPENROUTER_API_KEY';
    const key = process.env[envName]?.trim() || '';
    if (!key || key === 'your-openrouter-api-key-here') {
      throw new ProviderConfigurationError(
        `Missing ${envName}. Set it in your local .env file or run in OPERATOR_MODE=mock.`
      );
    }
    return key;
  }

  async complete(request: ModelRequest): Promise<ModelCompletion> {
    const apiKey = this.resolveApiKey();
    const baseUrl = (this.options.baseUrl || process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
    const fetchFn = this.options.fetchFn ?? fetch;

    const payload = {
      model: request.agent.modelConfig.model,
      temperature: request.agent.modelConfig.temperature,
      max_tokens: request.agent.modelConfig.maxTokensPerStep,
      messages: [
        {
          role: 'system',
          content: [
            request.systemPrompt,
            `## Assembled Context\n${request.contextText}`,
            `## Available Tools\n${request.availableTools
              .map((tool) => `- ${tool.name}: ${tool.description}`)
              .join('\n') || '(none)'}`
          ].join('\n\n')
        },
        ...request.messages.map((message) => {
          if (message.role === 'assistant' && message.toolCalls?.length) {
            return {
              role: 'assistant',
              content: message.content || null,
              tool_calls: message.toolCalls.map((call) => ({
                id: call.callId,
                type: 'function',
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.args)
                }
              }))
            };
          }
          if (message.role === 'tool') {
            return {
              role: 'tool',
              tool_call_id: message.toolCallId,
              content: message.content
            };
          }
          return { role: message.role, content: message.content };
        })
      ],
      ...(request.availableTools.length > 0
        ? {
            tools: request.availableTools.map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema ?? {
                  type: 'object',
                  additionalProperties: true
                }
              }
            })),
            tool_choice: 'auto',
            parallel_tool_calls: false
          }
        : {})
    };

    const response = await fetchFn(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': 'Northstar Operator Agent (TRP2 Week 3)'
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      throw new Error(`OpenRouter request failed with HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
      };
    };

    const modelMessage = data.choices?.[0]?.message;
    const content = modelMessage?.content ?? '';
    const rawToolCall = modelMessage?.tool_calls?.[0];
    let toolCall: ProposedToolCall | undefined;
    if (rawToolCall) {
      const name = rawToolCall.function?.name;
      const rawArguments = rawToolCall.function?.arguments;
      if (typeof name !== 'string' || typeof rawArguments !== 'string') {
        throw new Error('OpenRouter returned an invalid tool call.');
      }
      let args: unknown;
      try {
        args = JSON.parse(rawArguments) as unknown;
      } catch {
        throw new Error('OpenRouter returned invalid tool arguments.');
      }
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        throw new Error('OpenRouter returned invalid tool arguments.');
      }
      toolCall = {
        name,
        args: args as Record<string, unknown>,
        ...(typeof rawToolCall.id === 'string' ? { callId: rawToolCall.id } : {})
      };
    }
    const usage: TokenUsage | null =
      data.usage && typeof data.usage.total_tokens === 'number'
        ? {
            promptTokens: data.usage.prompt_tokens ?? 0,
            completionTokens: data.usage.completion_tokens ?? 0,
            totalTokens: data.usage.total_tokens
          }
        : null;

    // Only label cost as "measured" when the provider explicitly returns usage.cost.
    const hasMeasuredCost = typeof data.usage?.cost === 'number';
    return {
      provider: 'openrouter',
      model: data.model || request.agent.modelConfig.model,
      reasoningSummary: 'OpenRouter completion received.',
      finalText: content || undefined,
      toolCall,
      usage,
      costUsd: hasMeasuredCost ? data.usage!.cost! : null,
      costSource: hasMeasuredCost ? 'measured' : 'estimated'
    };
  }
}
