import { CostSource, TokenUsage } from '../observability';
import { ResolvedAgentRecord } from '../registries';

export interface ProposedToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolName?: string;
}

export interface ModelRequest {
  agent: ResolvedAgentRecord;
  systemPrompt: string;
  contextText: string;
  messages: ConversationMessage[];
  availableTools: Array<{ name: string; description: string }>;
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

    const toolListText = request.availableTools
      .map((t) => `- ${t.name}: ${t.description}`)
      .join('\n');

    const payload = {
      model: request.agent.modelConfig.model,
      temperature: request.agent.modelConfig.temperature,
      max_tokens: request.agent.modelConfig.maxTokensPerStep,
      messages: [
        {
          role: 'system',
          content: `${request.systemPrompt}\n\n## Assembled Context\n${request.contextText}\n\n## Allowed Tools\n${toolListText || '(none)'}`
        },
        ...request.messages.map((m) => ({
          role: m.role === 'tool' ? 'user' : m.role,
          content: m.role === 'tool' ? `[tool_result:${m.toolName || 'tool'}] ${m.content}` : m.content
        }))
      ]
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
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
      };
    };

    const content = data.choices?.[0]?.message?.content ?? '';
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
      finalText: content,
      usage,
      costUsd: hasMeasuredCost ? data.usage!.cost! : null,
      costSource: hasMeasuredCost ? 'measured' : 'estimated'
    };
  }
}
