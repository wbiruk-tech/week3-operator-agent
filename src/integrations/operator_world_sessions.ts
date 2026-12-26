import { createHash } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { PolicyTier } from '../registries';
import type { DynamicAgentTool } from '../executor';
import { FactoryEndpointStore } from '../persistence/factory_endpoint_store';
import {
  WorldMcpClient,
  WorldMcpClientOptions,
  WorldMcpError
} from './world_mcp_client';

export interface WorldCredentials {
  mcp_url: string;
  operator_token: string;
  expires_at: string;
}

export class OperatorWorldSessionError extends Error {
  constructor(
    readonly code:
      | 'world_stopped'
      | 'session_exists'
      | 'session_unavailable'
      | 'action_in_progress'
      | 'action_indeterminate'
      | 'action_failed'
      | 'session_close_failed'
  ) {
    super(`Operator World session failed (${code}).`);
    this.name = 'OperatorWorldSessionError';
  }
}

export class OperatorWorldSessions {
  private readonly sessions = new Map<
    string,
    { clientName: string; client: WorldMcpClient }
  >();
  private readonly clientsBeingOpened = new Set<string>();
  private readonly runsBeingOpened = new Set<string>();
  private readonly pendingWorldCalls = new Set<Promise<void>>();
  private closing = false;
  private recoveryFailureCount = 0;

  constructor(
    private readonly store: FactoryEndpointStore,
    private readonly clientOptions: WorldMcpClientOptions = {},
    private readonly leaseDurationMs = 120_000
  ) {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error('World session lease duration must be a positive integer.');
    }
  }

  get activeCount(): number {
    return [...this.sessions.values()].filter(({ client }) => !client.isClosed).length;
  }

  get recoveryFailures(): number {
    return this.recoveryFailureCount;
  }

  getTools(runId: string): readonly import('@modelcontextprotocol/sdk/types.js').Tool[] {
    const active = this.sessions.get(runId);
    if (!active || active.client.isClosed) {
      throw new OperatorWorldSessionError('session_unavailable');
    }
    return active.client.tools;
  }

  createAgentTools(
    runId: string,
    policyForTool: (tool: Tool) => PolicyTier,
    signal?: AbortSignal
  ): DynamicAgentTool[] {
    const active = this.sessions.get(runId);
    if (!active || active.client.isClosed) {
      throw new OperatorWorldSessionError('session_unavailable');
    }
    return active.client.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema as Record<string, unknown>,
      policyTier: policyForTool(tool),
      validate: (args) =>
        !signal?.aborted &&
        active.client.validateToolArguments(tool.name, args) &&
        !active.client.containsCredential(args),
      handler: async (args, context) => {
        try {
          const data = await this.callTool(
            runId,
            context.eventId,
            context.toolCallId ?? `${context.eventId}:${tool.name}`,
            tool.name,
            args,
            signal
          );
          return {
            ok: true,
            summary: 'World MCP confirmed the tool call.',
            data
          };
        } catch {
          return {
            ok: false,
            summary: 'World MCP tool outcome is indeterminate; automatic retry was prevented.',
            terminal: true
          };
        }
      }
    }));
  }

  async ensureRecoveredRun(runId: string, signal?: AbortSignal): Promise<boolean> {
    if (this.sessions.has(runId)) return true;
    try {
      return await this.restoreAcceptedRun(runId, signal);
    } catch (error) {
      if (error instanceof WorldMcpError || error instanceof OperatorWorldSessionError) {
        return false;
      }
      throw error;
    }
  }

  async restoreAcceptedRuns(): Promise<void> {
    if (this.store.hasOperatorStopIntent()) return;
    const seenClients = new Set<string>();
    for (const candidate of this.store.getAcceptedOperatorRuns()) {
      if (typeof candidate.request !== 'object' || candidate.request === null) continue;
      const clientName = (candidate.request as Record<string, unknown>).client_name;
      if (typeof clientName !== 'string' || seenClients.has(clientName)) continue;
      seenClients.add(clientName);
      try {
        await this.restoreAcceptedRun(candidate.runId);
      } catch (error) {
        if (
          error instanceof WorldMcpError ||
          error instanceof OperatorWorldSessionError
        ) {
          this.recoveryFailureCount++;
          continue;
        }
        throw error;
      }
    }
  }

  async open(
    clientName: string,
    runId: string,
    credentials: WorldCredentials,
    signal?: AbortSignal
  ): Promise<readonly import('@modelcontextprotocol/sdk/types.js').Tool[]> {
    if (this.closing || this.store.hasOperatorStopIntent()) {
      throw new OperatorWorldSessionError('world_stopped');
    }
    if (
      this.sessions.has(runId) ||
      this.runsBeingOpened.has(runId) ||
      this.clientsBeingOpened.has(clientName) ||
      [...this.sessions.values()].some((session) => session.clientName === clientName)
    ) {
      throw new OperatorWorldSessionError('session_exists');
    }

    this.clientsBeingOpened.add(clientName);
    this.runsBeingOpened.add(runId);
    let client: WorldMcpClient | undefined;
    try {
      client = await WorldMcpClient.connect(
        credentials.mcp_url,
        credentials.operator_token,
        credentials.expires_at,
        { ...this.clientOptions, signal }
      );
      if (signal?.aborted || this.closing || this.store.hasOperatorStopIntent()) {
        await client.close();
        throw new OperatorWorldSessionError('world_stopped');
      }
      this.sessions.set(runId, { clientName, client });
      return client.tools;
    } catch (error) {
      if (client && !this.sessions.has(runId)) {
        try {
          await client.close();
        } catch {
          throw new OperatorWorldSessionError('session_close_failed');
        }
      }
      if (error instanceof OperatorWorldSessionError) throw error;
      if (error instanceof WorldMcpError) throw error;
      throw new WorldMcpError('connection_failed');
    } finally {
      this.clientsBeingOpened.delete(clientName);
      this.runsBeingOpened.delete(runId);
    }
  }

  async restoreAcceptedRun(runId: string, signal?: AbortSignal): Promise<boolean> {
    if (this.sessions.has(runId)) return true;
    const record = this.store.getIdempotencyRecord('operator_run_id', runId);
    if (
      !record ||
      record.state !== 'completed' ||
      typeof record.response !== 'object' ||
      record.response === null ||
      !('accepted' in record.response) ||
      record.response.accepted !== true ||
      typeof record.request !== 'object' ||
      record.request === null
    ) {
      return false;
    }
    const request = record.request as Record<string, unknown>;
    const world = request.world;
    if (
      typeof request.client_name !== 'string' ||
      typeof world !== 'object' ||
      world === null ||
      !('mcp_url' in world) ||
      !('operator_token' in world) ||
      !('expires_at' in world) ||
      typeof world.mcp_url !== 'string' ||
      typeof world.operator_token !== 'string' ||
      typeof world.expires_at !== 'string'
    ) {
      return false;
    }
    await this.open(request.client_name, runId, {
      mcp_url: world.mcp_url,
      operator_token: world.operator_token,
      expires_at: world.expires_at
    }, signal);
    return true;
  }

  async callTool(
    runId: string,
    eventId: string,
    operationId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    const operationKey = `world-call:${createHash('sha256')
      .update(JSON.stringify([runId, eventId, operationId]))
      .digest('hex')}`;
    const request = {
      run_id: runId,
      event_id: eventId,
      operation_id: operationId,
      tool_name: toolName,
      arguments: args
    };
    const claim = this.store.claimOperatorIdempotency(
      'operator_event_id',
      operationKey,
      request,
      this.leaseDurationMs
    );
    if (claim.status === 'completed') return claim.response;
    if (claim.status === 'in_progress') {
      throw new OperatorWorldSessionError('action_in_progress');
    }
    if (claim.status === 'indeterminate') {
      throw new OperatorWorldSessionError('action_indeterminate');
    }

    if (signal?.aborted || this.closing || this.store.hasOperatorStopIntent()) {
      this.store.markOperatorIdempotencyIndeterminate(
        'operator_event_id',
        operationKey,
        claim.ownerId
      );
      throw new OperatorWorldSessionError(
        signal?.aborted ? 'action_failed' : 'world_stopped'
      );
    }

    const active = this.sessions.get(runId);
    if (!active || active.client.isClosed) {
      this.store.markOperatorIdempotencyIndeterminate(
        'operator_event_id',
        operationKey,
        claim.ownerId
      );
      throw new OperatorWorldSessionError('session_unavailable');
    }
    if (!active.client.tools.some((tool) => tool.name === toolName)) {
      this.store.markOperatorIdempotencyIndeterminate(
        'operator_event_id',
        operationKey,
        claim.ownerId
      );
      throw new WorldMcpError('tool_not_found');
    }

    let result: unknown;
    let trackedCall: Promise<void> | undefined;
    try {
      if (this.closing || this.store.hasOperatorStopIntent()) {
        throw new OperatorWorldSessionError('world_stopped');
      }
      const pending = active.client.callTool(toolName, args, { signal });
      trackedCall = pending.then(
        () => undefined,
        () => undefined
      );
      this.pendingWorldCalls.add(trackedCall);
      result = await pending;
    } catch (error) {
      this.store.markOperatorIdempotencyIndeterminate(
        'operator_event_id',
        operationKey,
        claim.ownerId
      );
      if (error instanceof WorldMcpError) throw error;
      throw new OperatorWorldSessionError('action_failed');
    } finally {
      if (trackedCall) this.pendingWorldCalls.delete(trackedCall);
    }
    this.store.completeOperatorIdempotency(
      'operator_event_id',
      operationKey,
      claim.ownerId,
      result
    );
    return result;
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.pendingWorldCalls]);
    const active = [...this.sessions.values()];
    this.sessions.clear();
    const results = await Promise.allSettled(
      active.map(({ client }) => client.close())
    );
    if (results.some((result) => result.status === 'rejected')) {
      throw new OperatorWorldSessionError('session_close_failed');
    }
  }

  async closeRun(runId: string): Promise<void> {
    const active = this.sessions.get(runId);
    if (!active) return;
    this.sessions.delete(runId);
    await active.client.close();
  }
}
