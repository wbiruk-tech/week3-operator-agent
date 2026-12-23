import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getSendableClaims,
  loadRegistryBundle,
  ProductRecordSchema,
  RegistryValidationError
} from '../src/registries';

const ROOT = path.resolve(__dirname, '../..');
const REGISTRIES_DIR = path.join(ROOT, 'registries');

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(srcPath, dstPath);
    else fs.copyFileSync(srcPath, dstPath);
  }
}

function makeTempRegistriesCopy(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reg-test-'));
  copyDirRecursive(REGISTRIES_DIR, tmp);
  return tmp;
}

test('registries: canonical bundle loads cleanly with owner, 2 products, and 5 concrete agents', () => {
  const bundle = loadRegistryBundle(REGISTRIES_DIR);

  assert.equal(bundle.owners.size, 1);
  const owner = bundle.owners.get('alex-rivera');
  assert.ok(owner);
  assert.equal(owner.businessName, 'Northstar Operator');
  assert.equal(owner.fictional, true);
  assert.equal(owner.rules.length, 12);
  assert.equal(owner.goal.metric, 'qualified_calls_booked');

  assert.equal(bundle.products.size, 2);
  assert.ok(bundle.products.has('halden-trail-delivery-harness'));
  assert.ok(bundle.products.has('spec-architecture-readiness-review'));

  // Abstract base is in rawAgents but NOT exposed as a runnable concrete agent
  assert.ok(bundle.rawAgents.has('base-prospect-facing'));
  assert.equal(bundle.agents.has('base-prospect-facing'), false);
  assert.deepEqual(
    Array.from(bundle.agents.keys()).sort(),
    ['conversation', 'lead-operator', 'outreach', 'pilot-delivery', 'research']
  );
});

test('registries: Product 1 (Halden Trail) stays honest about development_candidate status and unverified claims', () => {
  const bundle = loadRegistryBundle(REGISTRIES_DIR);
  const p1 = bundle.products.get('halden-trail-delivery-harness');
  assert.ok(p1);
  assert.equal(p1.status, 'development_candidate');
  assert.equal(p1.deliveryChannel.type, 'factory_contract_v1');
  assert.equal(p1.deliveryChannel.verified, false);
  assert.deepEqual(p1.deliveryChannel.supportedTools, [
    'describe',
    'submit_order',
    'order_status',
    'deliver'
  ]);
  assert.ok(p1.knownGaps.length >= 3);

  const sendable = getSendableClaims(p1);
  assert.equal(sendable.some((c) => c.id === 'HT-C04'), false, 'Unverified claim HT-C04 must never be sendable');
  assert.equal(sendable.some((c) => c.id === 'HT-C03'), false, 'Partially supported claim HT-C03 must not be sendable as proven');
  assert.equal(sendable.every((c) => c.evidenceRefs.length > 0), true);
});

test('registries: Product 2 loads through the exact same agents as Product 1 (data-only extensibility)', () => {
  const tmp = makeTempRegistriesCopy();
  try {
    const p3 = {
      schemaVersion: '1.0',
      id: 'ci-pipeline-hygiene-audit',
      version: '1.0.0',
      name: 'CI Pipeline Hygiene Audit',
      status: 'draft',
      ownerId: 'alex-rivera',
      servingAgents: ['lead-operator', 'research', 'outreach', 'conversation', 'pilot-delivery'],
      targetCustomer: 'Small teams with flaky CI builds.',
      problem: 'Slow or flaky test runs delay releases.',
      expectedOutcome: 'Written audit memo listing top flaky stages and remediation options.',
      fitSignals: ['Uses automated CI pipelines'],
      pricing: {
        unit: 'fixed_scope_audit',
        pilotPriceUsd: 350,
        recurringPriceUsd: null,
        currency: 'USD',
        approvedDiscounts: [],
        fictionalProposal: true
      },
      claims: [
        {
          id: 'CI-C01',
          statement: 'Draft offer added purely via registry JSON with no code change.',
          status: 'unverified',
          evidenceRefs: [],
          measuredAt: null
        }
      ],
      limitations: ['Fictional test product only.'],
      knownGaps: ['Not yet delivered.'],
      deliveryChannel: {
        type: 'sandbox_mock',
        contractVersion: '1',
        supportedTools: ['submit_order', 'order_status'],
        verified: false
      },
      capacity: { maxConcurrentPilots: 2, leadTimeDays: 3 },
      objections: [],
      lineage: [
        {
          version: '1.0.0',
          changedAt: '2026-12-23T21:55:00Z',
          changedBy: 'test-runner',
          reason: 'Verify adding a brand-new product requires zero agent or loader code changes.',
          evalsPassed: []
        }
      ]
    };
    fs.writeFileSync(path.join(tmp, 'products', 'ci-pipeline-hygiene-audit.json'), JSON.stringify(p3, null, 2));

    const bundle = loadRegistryBundle(tmp);
    assert.equal(bundle.products.size, 3);
    assert.equal(bundle.agents.size, 5);
    assert.deepEqual(bundle.products.get('ci-pipeline-hygiene-audit')?.servingAgents, [
      'lead-operator',
      'research',
      'outreach',
      'conversation',
      'pilot-delivery'
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('registries: all concrete agents inherit base immutable safety rules and protected context keys', () => {
  const bundle = loadRegistryBundle(REGISTRIES_DIR);
  const baseSafety = bundle.rawAgents.get('base-prospect-facing')!.immutableSafetyRules!;
  const baseProtected = bundle.rawAgents.get('base-prospect-facing')!.contextRecipe!.protectedKeys!;

  for (const agent of bundle.agents.values()) {
    for (const rule of baseSafety) {
      assert.ok(agent.immutableSafetyRules.includes(rule), `${agent.id} missing immutable rule ${rule}`);
    }
    for (const key of baseProtected) {
      assert.ok(agent.contextRecipe.protectedKeys.includes(key), `${agent.id} missing protected key ${key}`);
    }
    const optedOutTool = agent.allowedTools.find((t) => t.name === 'contact_opted_out_prospect');
    assert.equal(optedOutTool?.policyTier, 'never', `${agent.id} must lock contact_opted_out_prospect at never`);
  }

  // Context isolation check: prospect-facing specialists exclude pipeline_summary
  assert.ok(bundle.agents.get('research')!.contextRecipe.excludeSources.includes('pipeline_summary'));
  assert.ok(bundle.agents.get('outreach')!.contextRecipe.excludeSources.includes('pipeline_summary'));
  assert.ok(bundle.agents.get('conversation')!.contextRecipe.excludeSources.includes('pipeline_summary'));
  // Lead operator DOES see pipeline_summary
  assert.ok(bundle.agents.get('lead-operator')!.contextRecipe.includeSources.includes('pipeline_summary'));
});

test('registries: override lock rejects weakening a locked never-tier tool', () => {
  const tmp = makeTempRegistriesCopy();
  try {
    const outreachPath = path.join(tmp, 'agents', 'outreach.json');
    const outreach = JSON.parse(fs.readFileSync(outreachPath, 'utf8'));
    outreach.allowedTools.push({
      name: 'contact_opted_out_prospect',
      policyTier: 'act',
      description: 'Attempted unsafe override.'
    });
    fs.writeFileSync(outreachPath, JSON.stringify(outreach, null, 2));

    assert.throws(
      () => loadRegistryBundle(tmp),
      (err: unknown) =>
        err instanceof RegistryValidationError &&
        /cannot weaken locked tool "contact_opted_out_prospect"/i.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('registries: supported product claim without evidenceRefs is rejected by schema', () => {
  const bad = {
    ...JSON.parse(
      fs.readFileSync(path.join(REGISTRIES_DIR, 'products', 'spec-architecture-readiness-review.json'), 'utf8')
    ),
    claims: [
      {
        id: 'BAD-C01',
        statement: 'We guarantee 10x speed.',
        status: 'supported',
        evidenceRefs: [],
        measuredAt: '2026-12-23T21:55:00Z'
      }
    ]
  };
  const parsed = ProductRecordSchema.safeParse(bad);
  assert.equal(parsed.success, false);
});

test('registries: cross-reference check rejects unknown ownerId or unknown servingAgent', () => {
  const tmp = makeTempRegistriesCopy();
  try {
    const p2Path = path.join(tmp, 'products', 'spec-architecture-readiness-review.json');
    const p2 = JSON.parse(fs.readFileSync(p2Path, 'utf8'));
    p2.ownerId = 'missing-owner';
    fs.writeFileSync(p2Path, JSON.stringify(p2, null, 2));

    assert.throws(
      () => loadRegistryBundle(tmp),
      (err: unknown) => err instanceof RegistryValidationError && /unknown ownerId/i.test(err.message)
    );

    p2.ownerId = 'alex-rivera';
    p2.servingAgents = ['nonexistent-agent'];
    fs.writeFileSync(p2Path, JSON.stringify(p2, null, 2));

    assert.throws(
      () => loadRegistryBundle(tmp),
      (err: unknown) => err instanceof RegistryValidationError && /unknown or abstract serving agent/i.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('registries: optional evidenceBaseDirs catches missing evidence files', () => {
  const emptyEvidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-ev-empty-'));
  try {
    assert.throws(
      () =>
        loadRegistryBundle(REGISTRIES_DIR, {
          evidenceBaseDirs: { 'halden-trail-delivery-harness': emptyEvidenceDir }
        }),
      (err: unknown) => err instanceof RegistryValidationError && /missing evidence file/i.test(err.message)
    );
  } finally {
    fs.rmSync(emptyEvidenceDir, { recursive: true, force: true });
  }
});
