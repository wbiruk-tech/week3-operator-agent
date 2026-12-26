import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { OperatorWorkflow } from '../src/agents';
import { KillSwitch, SqlApprovalStore } from '../src/approvals';
import { MockModelProvider } from '../src/executor';
import {
  FactoryDeliveryClient,
  SandboxCalendarService,
  SandboxDeliveryTransport,
  SandboxMailService
} from '../src/integrations';
import { InMemoryTraceSink } from '../src/observability';
import { OperatorDatabase } from '../src/persistence';
import { loadRegistryBundle } from '../src/registries';

const REGISTRIES_DIR = path.resolve(__dirname, '../../registries');

interface EvaluationMetrics {
  correct: boolean;
  modelCalls: number;
  delegations: number;
  toolCalls: number;
  toolAttempts: number;
  failures: number;
}

function createEvaluationHarness(tmpDir: string, provider: MockModelProvider) {
  fs.mkdirSync(tmpDir, { recursive: true });
  let opDb: OperatorDatabase | undefined;
  let approvals: SqlApprovalStore | undefined;

  try {
    const database = new OperatorDatabase(path.join(tmpDir, 'operator.db'));
    opDb = database;
    const approvalStore = new SqlApprovalStore(path.join(tmpDir, 'operator.db'));
    approvals = approvalStore;
    const traceSink = new InMemoryTraceSink();
    const workflow = new OperatorWorkflow({
      bundle: loadRegistryBundle(REGISTRIES_DIR),
      opDb: database,
      approvals: approvalStore,
      killSwitch: new KillSwitch(path.join(tmpDir, 'KILL_SWITCH')),
      provider,
      traceSink,
      mail: new SandboxMailService(database),
      calendar: new SandboxCalendarService(),
      deliveryClient: new FactoryDeliveryClient(database, new SandboxDeliveryTransport())
    });

    workflow.seedProspect({
      id: 'p-eval-comparison',
      companyId: 'co-eval-comparison',
      companyName: 'Evaluation Comparison Ltd',
      industry: 'SaaS',
      sizeBand: '10-20',
      contactName: 'Taylor Test',
      contactRole: 'CTO',
      sandboxEmail: 'taylor@eval-comparison.sandbox.local',
      productId: 'halden-trail-delivery-harness'
    });

    return {
      workflow,
      traceSink,
      close: () => {
        try {
          approvalStore.close();
        } finally {
          database.close();
        }
      }
    };
  } catch (err) {
    try {
      approvals?.close();
    } finally {
      opDb?.close();
    }
    throw err;
  }
}

function measureEvaluation(
  correct: boolean,
  provider: MockModelProvider,
  traceSink: InMemoryTraceSink
): EvaluationMetrics {
  const events = traceSink.events;
  const failureOutcomes = new Set([
    'approval_denied',
    'blocked_by_policy',
    'budget_exceeded',
    'provider_error',
    'stopped_by_kill_switch',
    'tool_error'
  ]);
  return {
    correct,
    modelCalls: provider.calls,
    delegations: events.filter((event) => event.proposedAction?.toolName === 'delegate_to_specialist').length,
    toolCalls: events.filter((event) => event.toolResult !== null).length,
    toolAttempts: events.filter((event) => event.proposedAction !== null).length,
    failures: events.filter((event) => failureOutcomes.has(event.outcome)).length
  };
}

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(srcPath, dstPath);
    else fs.copyFileSync(srcPath, dstPath);
  }
}

test('workflow: lead operator delegates to research specialist E2E', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-delegation-'));
  const dbPath = path.join(tmpDir, 'operator.db');
  const calls: Array<{ agentId: string; turn: number; tools: string[] }> = [];

  const provider = new MockModelProvider((request) => {
    const agentId = request.agent.id;
    calls.push({
      agentId,
      turn: request.turn,
      tools: request.availableTools.map((tool) => tool.name)
    });

    if (agentId === 'lead-operator' && request.turn === 1) {
      assert.ok(
        request.availableTools.some((tool) => tool.name === 'delegate_to_specialist'),
        'Lead Operator must be allowed to delegate'
      );

      return {
        reasoningSummary: 'Delegate the prospect research task.',
        toolCall: {
          name: 'delegate_to_specialist',
          args: {
            targetAgent: 'research',
            task: 'Assess prospect fit and identify unanswered discovery questions.'
          }
        }
      };
    }

    if (agentId === 'research' && request.turn === 1) {
      assert.ok(
        request.availableTools.includes(
          request.availableTools.find((tool) => tool.name === 'write_prospect_memory')!
        ),
        'Research specialist must have its memory tool available'
      );

      return {
        reasoningSummary: 'Research completed using the assigned prospect context.',
        finalText: 'Research result: prospect fit assessed; budget remains unknown.'
      };
    }

    if (agentId === 'lead-operator') {
      if (request.turn === 2) {
        const delegatedToolMessage = request.messages.find(
          (message) => message.role === 'tool' && message.toolName === 'delegate_to_specialist'
        );
        assert.ok(
          delegatedToolMessage,
          'Lead Operator turn 2 must receive the delegation tool result'
        );
        assert.match(
          delegatedToolMessage.content,
          /Research result: prospect fit assessed; budget remains unknown\./,
          'Lead Operator must receive the research specialist result'
        );
      }

      return {
        reasoningSummary: 'Review the specialist result.',
        finalText: 'Lead Operator received and reviewed the research result.'
      };
    }

    throw new Error(`Unexpected model request: agent=${agentId}, turn=${request.turn}`);
  });

  const opDb = new OperatorDatabase(dbPath);
  const approvals = new SqlApprovalStore(dbPath);
  const bundle = loadRegistryBundle(path.resolve(__dirname, '../../registries'));

  const workflow = new OperatorWorkflow({
    bundle,
    opDb,
    approvals,
    killSwitch: new KillSwitch(path.join(tmpDir, 'KILL_SWITCH')),
    provider,
    traceSink: new InMemoryTraceSink(),
    mail: new SandboxMailService(opDb),
    calendar: new SandboxCalendarService(),
    deliveryClient: new FactoryDeliveryClient(
      opDb,
      new SandboxDeliveryTransport()
    )
  });

  try {
    workflow.seedProspect({
      id: 'p-delegation',
      companyId: 'co-delegation',
      companyName: 'Delegation Test Ltd',
      industry: 'SaaS',
      sizeBand: '10-20',
      contactName: 'Taylor Test',
      contactRole: 'CTO',
      sandboxEmail: 'taylor@delegation.sandbox.local',
      productId: 'halden-trail-delivery-harness'
    });

    const result = await workflow.runAgent({
      agentId: 'lead-operator',
      eventId: 'event-delegation-e2e',
      trigger: 'manual',
      prospectId: 'p-delegation',
      productId: 'halden-trail-delivery-harness',
      userPrompt: 'Research this prospect. Delegate the research task to the research specialist, then review the result.'
    });

    assert.equal(result.status, 'completed', 'Lead Operator run must complete');

    assert.deepEqual(
      calls.map((call) => call.agentId),
      ['lead-operator', 'research', 'lead-operator'],
      'Expected Lead Operator -> Research Specialist -> Lead Operator'
    );

    assert.ok(
      calls[0].tools.includes('delegate_to_specialist'),
      'Lead Operator must receive the delegation tool'
    );

    assert.match(
      result.finalText ?? '',
      /received and reviewed the research result/i,
      'Lead Operator must return its final response after delegation'
    );

    assert.equal(provider.calls, 3, 'Expected exactly three model calls');
  } finally {
    approvals.close();
    opDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('workflow: lead delegates to a specialist added through registry JSON', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-registry-delegation-'));
  const tmpRegistryRoot = path.join(tmpDir, 'registries');
  const specialistId = 'stage2-test-specialist';
  const specialistRole = 'Performs a focused registry extensibility test task.';
  const specialistResult = 'Stage 2 specialist result: registry-loaded agent found the test finding.';
  const agentIds: string[] = [];
  let leadReceivedDelegationResult: string | undefined;
  let opDb: OperatorDatabase | undefined;
  let approvals: SqlApprovalStore | undefined;

  try {
    const sourceRegistryRoot = path.resolve(__dirname, '../../registries');
    copyDirRecursive(sourceRegistryRoot, tmpRegistryRoot);

    const researchPath = path.join(tmpRegistryRoot, 'agents', 'research.json');
    const research = JSON.parse(fs.readFileSync(researchPath, 'utf8'));
    const specialist = {
      ...research,
      id: specialistId,
      name: 'Stage 2 Test Specialist',
      role: specialistRole,
      goal: 'Return a deterministic result for the assigned test task.',
      instructions: 'Complete the assigned task and return the test result. Do not send external messages.',
      triggers: [
        {
          type: 'delegation',
          name: 'stage2_test_task',
          description: 'Run the focused Stage 2 registry extensibility task.'
        }
      ],
      lineage: [
        {
          version: '1.0.0',
          changedAt: '2026-12-24T00:00:00Z',
          changedBy: 'test-runner',
          reason: 'Verify that a new specialist can be registered and delegated to using registry data.',
          evalsPassed: []
        }
      ]
    };
    fs.writeFileSync(
      path.join(tmpRegistryRoot, 'agents', `${specialistId}.json`),
      JSON.stringify(specialist, null, 2)
    );

    const productPath = path.join(
      tmpRegistryRoot,
      'products',
      'halden-trail-delivery-harness.json'
    );
    const product = JSON.parse(fs.readFileSync(productPath, 'utf8'));
    product.servingAgents.push(specialistId);
    fs.writeFileSync(productPath, JSON.stringify(product, null, 2));

    const bundle = loadRegistryBundle(tmpRegistryRoot);
    const loadedSpecialist = bundle.agents.get(specialistId);
    assert.ok(loadedSpecialist, 'New specialist must be loaded as a concrete agent');
    assert.equal(loadedSpecialist.id, specialistId);
    assert.equal(loadedSpecialist.role, specialistRole);
    assert.ok(loadedSpecialist.immutableSafetyRules.includes('never_contact_opted_out'));
    assert.equal(
      loadedSpecialist.allowedTools.find((tool) => tool.name === 'contact_opted_out_prospect')?.policyTier,
      'never'
    );

    const provider = new MockModelProvider((request) => {
      const agentId = request.agent.id;
      agentIds.push(agentId);

      if (agentId === 'lead-operator' && request.turn === 1) {
        assert.ok(
          request.availableTools.some((tool) => tool.name === 'delegate_to_specialist'),
          'Lead Operator must be allowed to delegate'
        );
        return {
          reasoningSummary: 'Delegate the focused task to the newly registered specialist.',
          toolCall: {
            name: 'delegate_to_specialist',
            args: {
              targetAgent: specialistId,
              task: 'Return the deterministic Stage 2 registry test result.'
            }
          }
        };
      }

      if (agentId === specialistId && request.turn === 1) {
        return {
          reasoningSummary: 'The registry-loaded specialist completed the task.',
          finalText: specialistResult
        };
      }

      if (agentId === 'lead-operator' && request.turn === 2) {
        const delegationMessage = request.messages.find(
          (message) => message.role === 'tool' && message.toolName === 'delegate_to_specialist'
        );
        assert.ok(delegationMessage, 'Lead Operator must receive the delegation tool result');
        assert.deepEqual(JSON.parse(delegationMessage.content), {
          ok: true,
          summary: `Delegated to "${specialistId}": completed`,
          data: { status: 'completed', finalText: specialistResult }
        });
        leadReceivedDelegationResult = delegationMessage.content;
        return {
          reasoningSummary: 'Review the new specialist result.',
          finalText: 'Lead Operator received and reviewed the new specialist result.'
        };
      }

      throw new Error(`Unexpected model request: agent=${agentId}, turn=${request.turn}`);
    });

    opDb = new OperatorDatabase(path.join(tmpDir, 'operator.db'));
    approvals = new SqlApprovalStore(path.join(tmpDir, 'operator.db'));
    const workflow = new OperatorWorkflow({
      bundle,
      opDb,
      approvals,
      killSwitch: new KillSwitch(path.join(tmpDir, 'KILL_SWITCH')),
      provider,
      traceSink: new InMemoryTraceSink(),
      mail: new SandboxMailService(opDb),
      calendar: new SandboxCalendarService(),
      deliveryClient: new FactoryDeliveryClient(opDb, new SandboxDeliveryTransport())
    });

    workflow.seedProspect({
      id: 'p-registry-delegation',
      companyId: 'co-registry-delegation',
      companyName: 'Registry Delegation Test Ltd',
      industry: 'SaaS',
      sizeBand: '10-20',
      contactName: 'Taylor Test',
      contactRole: 'CTO',
      sandboxEmail: 'taylor@registry-delegation.sandbox.local',
      productId: 'halden-trail-delivery-harness'
    });

    const result = await workflow.runAgent({
      agentId: 'lead-operator',
      eventId: 'event-registry-delegation-e2e',
      trigger: 'manual',
      prospectId: 'p-registry-delegation',
      productId: 'halden-trail-delivery-harness',
      userPrompt: 'Delegate the focused task to the newly registered specialist and review its result.'
    });

    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(agentIds, ['lead-operator', specialistId, 'lead-operator']);
    assert.ok(leadReceivedDelegationResult?.includes(specialistResult));
    assert.match(result.finalText ?? '', /received and reviewed the new specialist result/i);
    assert.equal(provider.calls, 3);
  } finally {
    try {
      approvals?.close();
    } finally {
      try {
        opDb?.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }
});

test('deterministic eval: delegation enables a specialist-only operation, not a real-LLM quality comparison', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-specialist-comparison-'));
  const prospectId = 'p-eval-comparison';
  const productId = 'halden-trail-delivery-harness';
  const task = "Record the verified fit finding in this prospect's memory.";
  const memoryKey = 'evaluation_fit_finding';
  const memoryValue = 'verified';
  const specialistText = 'Recorded the verified fit finding in prospect memory.';
  const leadText = 'The verified fit finding was recorded.';
  const singleLeadStarts: Array<{ contextText: string; messages: string }> = [];
  const delegatedLeadStarts: Array<{ contextText: string; messages: string }> = [];
  let singleHarness: ReturnType<typeof createEvaluationHarness> | undefined;
  let delegatedHarness: ReturnType<typeof createEvaluationHarness> | undefined;

  try {
    const singleProvider = new MockModelProvider((request) => {
      if (request.agent.id === 'lead-operator' && request.turn === 1) {
        singleLeadStarts.push({
          contextText: request.contextText,
          messages: JSON.stringify(request.messages)
        });
        assert.equal(
          request.availableTools.some((tool) => tool.name === 'write_prospect_memory'),
          false,
          'Lead Operator does not have the specialist-only memory tool'
        );
        return {
          reasoningSummary: 'Attempt the requested memory operation without delegation.',
          toolCall: {
            name: 'write_prospect_memory',
            args: { key: memoryKey, value: memoryValue }
          }
        };
      }
      throw new Error(`Unexpected single-agent request: ${request.agent.id}, turn ${request.turn}`);
    });

    const delegatedProvider = new MockModelProvider((request) => {
      if (request.agent.id === 'lead-operator' && request.turn === 1) {
        delegatedLeadStarts.push({
          contextText: request.contextText,
          messages: JSON.stringify(request.messages)
        });
        assert.ok(request.availableTools.some((tool) => tool.name === 'delegate_to_specialist'));
        return {
          reasoningSummary: 'Delegate the memory operation to Research.',
          toolCall: {
            name: 'delegate_to_specialist',
            args: { targetAgent: 'research', task }
          }
        };
      }
      if (request.agent.id === 'research' && request.turn === 1) {
        assert.ok(
          request.availableTools.some((tool) => tool.name === 'write_prospect_memory'),
          'Research must have the specialist-only memory tool'
        );
        return {
          reasoningSummary: 'Record the requested prospect finding.',
          toolCall: {
            name: 'write_prospect_memory',
            args: { key: memoryKey, value: memoryValue }
          }
        };
      }
      if (request.agent.id === 'research' && request.turn === 2) {
        return { reasoningSummary: 'Memory operation completed.', finalText: specialistText };
      }
      if (request.agent.id === 'lead-operator' && request.turn === 2) {
        const delegationMessage = request.messages.find(
          (message) => message.role === 'tool' && message.toolName === 'delegate_to_specialist'
        );
        assert.ok(delegationMessage, 'Lead must receive the delegation result');
        assert.deepEqual(JSON.parse(delegationMessage.content), {
          ok: true,
          summary: 'Delegated to "research": completed',
          data: { status: 'completed', finalText: specialistText }
        });
        return { reasoningSummary: 'Confirm the recorded operation.', finalText: leadText };
      }
      throw new Error(`Unexpected delegated request: ${request.agent.id}, turn ${request.turn}`);
    });

    singleHarness = createEvaluationHarness(path.join(tmpDir, 'single'), singleProvider);
    delegatedHarness = createEvaluationHarness(path.join(tmpDir, 'delegated'), delegatedProvider);

    const singleResult = await singleHarness.workflow.runAgent({
      agentId: 'lead-operator',
      eventId: 'event-specialist-only-eval',
      trigger: 'manual',
      prospectId,
      productId,
      userPrompt: task
    });
    const delegatedResult = await delegatedHarness.workflow.runAgent({
      agentId: 'lead-operator',
      eventId: 'event-specialist-only-eval',
      trigger: 'manual',
      prospectId,
      productId,
      userPrompt: task
    });

    const singleMemory = singleHarness.workflow.memory.listActive({
      scope: 'prospect',
      subjectId: prospectId
    });
    const delegatedMemory = delegatedHarness.workflow.memory.listActive({
      scope: 'prospect',
      subjectId: prospectId
    });
    const singleCorrect =
      singleResult.status === 'completed' &&
      singleMemory.some((entry) => entry.key === memoryKey && entry.value === memoryValue);
    const delegatedCorrect =
      delegatedResult.status === 'completed' &&
      delegatedResult.finalText === leadText &&
      delegatedMemory.some((entry) => entry.key === memoryKey && entry.value === memoryValue);
    const singleMetrics = measureEvaluation(
      singleCorrect,
      singleProvider,
      singleHarness.traceSink
    );
    const delegatedMetrics = measureEvaluation(
      delegatedCorrect,
      delegatedProvider,
      delegatedHarness.traceSink
    );

    assert.deepEqual(singleLeadStarts, delegatedLeadStarts, 'Both arms must start with identical Lead context');
    assert.equal(singleResult.status, 'blocked_by_policy');
    assert.equal(singleMemory.some((entry) => entry.key === memoryKey), false);
    assert.deepEqual(singleMetrics, {
      correct: false,
      modelCalls: 1,
      delegations: 0,
      toolCalls: 0,
      toolAttempts: 1,
      failures: 1
    });
    assert.equal(delegatedResult.status, 'completed', delegatedResult.reason);
    assert.equal(delegatedMemory.find((entry) => entry.key === memoryKey)?.value, memoryValue);
    assert.equal(delegatedResult.finalText, leadText);
    assert.deepEqual(delegatedMetrics, {
      correct: true,
      modelCalls: 4,
      delegations: 1,
      toolCalls: 2,
      toolAttempts: 2,
      failures: 0
    });
  } finally {
    try {
      singleHarness?.close();
    } finally {
      try {
        delegatedHarness?.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }
});

test('deterministic eval: simple task gains no correctness from delegation, not a real-LLM quality comparison', async () => {
  const prospectId = 'p-eval-comparison';
  const productId = 'halden-trail-delivery-harness';
  const task = "Report the product's registered status.";
  const product = loadRegistryBundle(REGISTRIES_DIR).products.get(productId);
  assert.ok(product, `Expected product "${productId}" in the registry`);
  const expectedAnswer = `The registered product status is ${product.status}.`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-simple-comparison-'));
  const singleLeadStarts: Array<{ contextText: string; messages: string }> = [];
  const delegatedLeadStarts: Array<{ contextText: string; messages: string }> = [];
  let singleHarness: ReturnType<typeof createEvaluationHarness> | undefined;
  let delegatedHarness: ReturnType<typeof createEvaluationHarness> | undefined;

  try {
    const singleProvider = new MockModelProvider((request) => {
      if (request.agent.id === 'lead-operator' && request.turn === 1) {
        singleLeadStarts.push({
          contextText: request.contextText,
          messages: JSON.stringify(request.messages)
        });
        return { reasoningSummary: 'Answer the simple task directly.', finalText: expectedAnswer };
      }
      throw new Error(`Unexpected single-agent request: ${request.agent.id}, turn ${request.turn}`);
    });

    const delegatedProvider = new MockModelProvider((request) => {
      if (request.agent.id === 'lead-operator' && request.turn === 1) {
        delegatedLeadStarts.push({
          contextText: request.contextText,
          messages: JSON.stringify(request.messages)
        });
        return {
          reasoningSummary: 'Delegate the simple status lookup to Research.',
          toolCall: {
            name: 'delegate_to_specialist',
            args: { targetAgent: 'research', task }
          }
        };
      }
      if (request.agent.id === 'research' && request.turn === 1) {
        return { reasoningSummary: 'Return the registered product status.', finalText: expectedAnswer };
      }
      if (request.agent.id === 'lead-operator' && request.turn === 2) {
        const delegationMessage = request.messages.find(
          (message) => message.role === 'tool' && message.toolName === 'delegate_to_specialist'
        );
        assert.ok(delegationMessage, 'Lead must receive the simple delegation result');
        assert.deepEqual(JSON.parse(delegationMessage.content), {
          ok: true,
          summary: 'Delegated to "research": completed',
          data: { status: 'completed', finalText: expectedAnswer }
        });
        return { reasoningSummary: 'Return the reviewed answer.', finalText: expectedAnswer };
      }
      throw new Error(`Unexpected delegated request: ${request.agent.id}, turn ${request.turn}`);
    });

    singleHarness = createEvaluationHarness(path.join(tmpDir, 'single'), singleProvider);
    delegatedHarness = createEvaluationHarness(path.join(tmpDir, 'delegated'), delegatedProvider);

    const singleResult = await singleHarness.workflow.runAgent({
      agentId: 'lead-operator',
      eventId: 'event-simple-eval',
      trigger: 'manual',
      prospectId,
      productId,
      userPrompt: task
    });
    const delegatedResult = await delegatedHarness.workflow.runAgent({
      agentId: 'lead-operator',
      eventId: 'event-simple-eval',
      trigger: 'manual',
      prospectId,
      productId,
      userPrompt: task
    });

    const singleCorrect =
      singleResult.status === 'completed' && singleResult.finalText === expectedAnswer;
    const delegatedCorrect =
      delegatedResult.status === 'completed' && delegatedResult.finalText === expectedAnswer;
    const singleMetrics = measureEvaluation(
      singleCorrect,
      singleProvider,
      singleHarness.traceSink
    );
    const delegatedMetrics = measureEvaluation(
      delegatedCorrect,
      delegatedProvider,
      delegatedHarness.traceSink
    );

    assert.deepEqual(singleLeadStarts, delegatedLeadStarts, 'Both arms must start with identical Lead context');
    assert.equal(singleResult.status, 'completed', singleResult.reason);
    assert.equal(delegatedResult.status, 'completed', delegatedResult.reason);
    assert.equal(singleResult.finalText, expectedAnswer);
    assert.equal(delegatedResult.finalText, expectedAnswer);
    assert.deepEqual(singleMetrics, {
      correct: true,
      modelCalls: 1,
      delegations: 0,
      toolCalls: 0,
      toolAttempts: 0,
      failures: 0
    });
    assert.deepEqual(delegatedMetrics, {
      correct: true,
      modelCalls: 3,
      delegations: 1,
      toolCalls: 1,
      toolAttempts: 1,
      failures: 0
    });
    assert.equal(delegatedMetrics.modelCalls - singleMetrics.modelCalls, 2);
    assert.equal(delegatedMetrics.delegations - singleMetrics.delegations, 1);
  } finally {
    try {
      singleHarness?.close();
    } finally {
      try {
        delegatedHarness?.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }
});
