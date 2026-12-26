import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ManualReviewDeliveryClient,
  SandboxManualReviewTransport
} from '../src/integrations';
import { OperatorDatabase } from '../src/persistence';
import { loadRegistryBundle } from '../src/registries';
import { createRuntime } from '../src/index';

const REGISTRIES_DIR = path.resolve(__dirname, '../../registries');

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'northstar-manual-review-'));
}

test('Product 1 and Product 2 keep separate delivery channels', () => {
  const bundle = loadRegistryBundle(REGISTRIES_DIR);
  const p1 = bundle.products.get('halden-trail-delivery-harness');
  const p2 = bundle.products.get('spec-architecture-readiness-review');
  assert.ok(p1);
  assert.ok(p2);
  assert.equal(p1.status, 'development_candidate');
  assert.equal(p1.deliveryChannel.type, 'factory_contract_v1');
  assert.equal(p1.deliveryChannel.verified, false);
  assert.equal(p2.status, 'sandbox_active');
  assert.equal(p2.deliveryChannel.type, 'manual_review_service');
  assert.equal(p2.deliveryChannel.verified, false);
  assert.deepEqual(p2.deliveryChannel.supportedTools, [
    'submit_review_intake',
    'check_review_status'
  ]);
});

test('manual review intake persists, deduplicates, checks status, and survives restart', async () => {
  const dataDir = temporaryDirectory();
  let runtime = createRuntime({ mode: 'mock', dataDir, registriesDir: REGISTRIES_DIR });
  try {
    const transport = new SandboxManualReviewTransport();
    const client = new ManualReviewDeliveryClient(runtime.database, transport);
    const bundle = runtime.bundle;
    const product = bundle.products.get('spec-architecture-readiness-review');
    assert.ok(product);

    runtime.workflow.seedProspect({
      id: 'review-prospect',
      companyId: 'review-company',
      companyName: 'Review Company',
      industry: 'SaaS',
      sizeBand: '5-10',
      contactName: 'Review Contact',
      contactRole: 'CTO',
      sandboxEmail: 'review@sandbox.local',
      productId: product.id,
      approvedForContact: true,
      qualifiedForGoal: false
    });
    runtime.workflow.markReviewAccepted('review-prospect');

    const approval = runtime.approvals.enqueue({
      runId: 'run-review-intake',
      eventId: 'evt-review-intake',
      requestedAction: 'submit_review_intake',
      requestingAgent: 'pilot-delivery',
      prospectId: 'review-prospect',
      productId: product.id,
      reason: 'Prospect consented to a fixed-scope readiness review.',
      evidenceSummary: 'Local review scope and required information supplied.',
      ownerRuleVersion: '1.0.0'
    });
    runtime.approvals.decide(approval.id, {
      approved: true,
      approvingOwner: 'alex-rivera',
      note: 'Approved local manual-review submission.'
    });

    const first = await client.submitIntake({
      intakeId: 'review-intake-001',
      runId: 'run-review-intake',
      prospectId: 'review-prospect',
      product,
      approvalId: approval.id,
      reviewScope: 'Review one staged feature specification.',
      requiredInfo: {
        specRefs: ['local/spec.md'],
        constraints: ['No production implementation'],
        desiredOutput: 'written readiness memo'
      }
    });
    assert.equal(first.deduplicated, false);
    assert.equal(first.intake.status, 'pending_review');
    assert.equal(first.intake.approvalId, approval.id);

    const duplicate = await client.submitIntake({
      intakeId: 'review-intake-001',
      runId: 'run-review-intake',
      prospectId: 'review-prospect',
      product,
      approvalId: approval.id,
      reviewScope: 'Review one staged feature specification.',
      requiredInfo: {
        specRefs: ['local/spec.md'],
        constraints: ['No production implementation'],
        desiredOutput: 'written readiness memo'
      }
    });
    assert.equal(duplicate.deduplicated, true);
    assert.equal(transport.submitCalls, 1);

    transport.advanceStatus('review-intake-001', 'approved');
    const approved = await client.checkStatus('review-intake-001');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.requiredInfo.desiredOutput, 'written readiness memo');

    await runtime.close();
    runtime = createRuntime({ mode: 'mock', dataDir, registriesDir: REGISTRIES_DIR });
    const restartedTransport = new SandboxManualReviewTransport();
    const restartedClient = new ManualReviewDeliveryClient(runtime.database, restartedTransport);
    const persisted = restartedClient.getIntake('review-intake-001');
    assert.ok(persisted);
    assert.equal(persisted.status, 'approved');
    assert.equal(persisted.approvalId, approval.id);
  } finally {
    await runtime.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('manual review rejects mismatched products, missing consent, missing approval, and invalid status', async () => {
  const dataDir = temporaryDirectory();
  const runtime = createRuntime({ mode: 'mock', dataDir, registriesDir: REGISTRIES_DIR });
  const transport = new SandboxManualReviewTransport();
  const client = new ManualReviewDeliveryClient(runtime.database, transport);
  try {
    const p1 = runtime.bundle.products.get('halden-trail-delivery-harness');
    const p2 = runtime.bundle.products.get('spec-architecture-readiness-review');
    assert.ok(p1);
    assert.ok(p2);

    runtime.workflow.seedProspect({
      id: 'review-security',
      companyId: 'review-security-company',
      companyName: 'Review Security Company',
      industry: 'SaaS',
      sizeBand: '5-10',
      contactName: 'Review Contact',
      contactRole: 'CTO',
      sandboxEmail: 'review-security@sandbox.local',
      productId: p2.id
    });

    await assert.rejects(
      client.submitIntake({
        intakeId: 'wrong-product',
        runId: 'run-wrong-product',
        prospectId: 'review-security',
        product: p1,
        approvalId: 'apr-mismatch',
        reviewScope: 'Mismatch',
        requiredInfo: { spec: 'local/spec.md' }
      }),
      /not configured for manual review/
    );

    await assert.rejects(
      client.submitIntake({
        intakeId: 'missing-required-info',
        runId: 'run-missing-required-info',
        prospectId: 'review-security',
        product: p2,
        approvalId: 'apr-missing',
        reviewScope: 'Missing required information',
        requiredInfo: {}
      }),
      /requiredInfo/
    );

    runtime.workflow.markReviewAccepted('review-security');
    await assert.rejects(
      client.submitIntake({
        intakeId: 'missing-owner-approval',
        runId: 'run-missing-owner-approval',
        prospectId: 'review-security',
        product: p2,
        approvalId: '',
        reviewScope: 'Missing owner approval',
        requiredInfo: { spec: 'local/spec.md' }
      }),
      /approvalId/
    );

    const approval = runtime.approvals.enqueue({
      runId: 'run-invalid-status',
      eventId: 'evt-invalid-status',
      requestedAction: 'submit_review_intake',
      requestingAgent: 'pilot-delivery',
      prospectId: 'review-security',
      productId: p2.id,
      reason: 'Local invalid-status test',
      ownerRuleVersion: '1.0.0'
    });
    runtime.approvals.decide(approval.id, {
      approved: true,
      approvingOwner: 'alex-rivera'
    });
    const submitted = await client.submitIntake({
      intakeId: 'invalid-status-intake',
      runId: 'run-invalid-status',
      prospectId: 'review-security',
      product: p2,
      approvalId: approval.id,
      reviewScope: 'Invalid status test',
      requiredInfo: { spec: 'local/spec.md' }
    });
    transport.injectInvalidStatus(submitted.intake.intakeId);
    await assert.rejects(
      client.checkStatus(submitted.intake.intakeId),
      /invalid status response/
    );
  } finally {
    await runtime.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
