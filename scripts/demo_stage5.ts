import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRuntime, LocalRuntime } from '../src/index';
import { MockModelProvider } from '../src/executor';

const registriesDir = path.resolve(__dirname, '../../registries');

async function main(): Promise<void> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-stage5-demo-'));
  let runtime: LocalRuntime | undefined;
  try {
    const mismatchProvider = new MockModelProvider((request) => {
      if (request.turn === 1) {
        return {
          reasoningSummary: 'Attempt the mismatched Product 2 pilot operation.',
          toolCall: {
            name: 'submit_pilot_order',
            args: { orderId: 'wrong-p2-pilot', requestText: 'Wrong product attempt' }
          }
        };
      }
      return { reasoningSummary: 'Should not reach this turn.', finalText: 'Unexpected.' };
    });
    runtime = createRuntime({ mode: 'mock', dataDir, registriesDir, provider: mismatchProvider });
    const p1 = runtime.bundle.products.get('halden-trail-delivery-harness');
    const p2 = runtime.bundle.products.get('spec-architecture-readiness-review');
    assert.ok(p1);
    assert.ok(p2);
    assert.equal(p1.status, 'development_candidate');
    assert.equal(p1.deliveryChannel.type, 'factory_contract_v1');
    assert.equal(p2.status, 'sandbox_active');
    assert.equal(p2.deliveryChannel.type, 'manual_review_service');

    runtime.workflow.seedProspect({
      id: 'stage5-review-prospect',
      companyId: 'stage5-review-company',
      companyName: 'Stage 5 Review Company',
      industry: 'SaaS',
      sizeBand: '5-10',
      contactName: 'Local Reviewer',
      contactRole: 'CTO',
      sandboxEmail: 'review@sandbox.local',
      productId: p2.id
    });
    runtime.workflow.markReviewAccepted('stage5-review-prospect');
    const approval = runtime.approvals.enqueue({
      runId: 'run-stage5-review',
      eventId: 'evt-stage5-review',
      requestedAction: 'submit_review_intake',
      requestingAgent: 'pilot-delivery',
      prospectId: 'stage5-review-prospect',
      productId: p2.id,
      reason: 'Prospect consented to a fixed-scope readiness review.',
      evidenceSummary: 'Local demo scope and required information supplied.',
      ownerRuleVersion: '1.0.0'
    });
    runtime.approvals.decide(approval.id, {
      approved: true,
      approvingOwner: 'alex-rivera',
      note: 'Approved local manual-review demonstration.'
    });

    const submitted = await runtime.manualReview.submitIntake({
      intakeId: 'stage5-review-intake-001',
      runId: 'run-stage5-review',
      prospectId: 'stage5-review-prospect',
      product: p2,
      approvalId: approval.id,
      reviewScope: 'Review one staged feature specification for missing requirements.',
      requiredInfo: {
        specRefs: ['local/spec.md'],
        constraints: ['Written memo only'],
        desiredOutput: 'scope boundaries, verification checklist, and risk register'
      }
    });
    assert.equal(submitted.deduplicated, false);
    assert.equal(submitted.intake.status, 'pending_review');
    await runtime.close();

    runtime = createRuntime({ mode: 'mock', dataDir, registriesDir, provider: mismatchProvider });
    const persisted = runtime.manualReview.getIntake('stage5-review-intake-001');
    assert.ok(persisted);
    assert.equal(persisted.status, 'pending_review');
    assert.equal(persisted.approvalId, approval.id);

    const mismatchedPilot = await runtime.workflow.runAgent({
      agentId: 'pilot-delivery',
      eventId: 'evt-stage5-wrong-pilot',
      trigger: 'pilot_approved',
      prospectId: 'stage5-review-prospect',
      productId: p2.id,
      userPrompt: 'Attempt to submit a Product 2 pilot through the Product 1 channel.'
    });
    assert.notEqual(mismatchedPilot.status, 'completed');

    console.log(JSON.stringify({
      mode: 'local_mock',
      product1: {
        id: p1.id,
        status: p1.status,
        channel: p1.deliveryChannel.type,
        verified: p1.deliveryChannel.verified
      },
      product2: {
        id: p2.id,
        status: p2.status,
        channel: p2.deliveryChannel.type,
        verified: p2.deliveryChannel.verified
      },
      manualReview: {
        intakeId: persisted.intakeId,
        statusAfterRestart: persisted.status,
        approvalPreserved: persisted.approvalId === approval.id,
        humanReviewRequired: true
      },
      mismatchedPilotRejected: mismatchedPilot.status !== 'completed',
      externalServicesContacted: false
    }, null, 2));
  } finally {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Stage 5 local demonstration failed: ${message}`);
  process.exitCode = 1;
});
