import crypto from 'node:crypto';
import { deriveIdempotencyKey, OperatorDatabase } from '../persistence';
import { ProductRecord } from '../registries';

export type ManualReviewStatus =
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'failed';

export interface ManualReviewIntake {
  intakeId: string;
  idempotencyKey: string;
  productId: string;
  productVersion: string;
  prospectId: string;
  approvalId: string;
  reviewScope: string;
  requiredInfo: Record<string, unknown>;
  status: ManualReviewStatus;
  externalRef: string | null;
  lastError: string | null;
  submittedAt: string;
  updatedAt: string;
}

export interface ManualReviewSubmitInput {
  intakeId?: string;
  runId: string;
  prospectId: string;
  product: ProductRecord;
  approvalId: string;
  reviewScope: string;
  requiredInfo: Record<string, unknown>;
}

export interface ManualReviewStatusInput {
  intakeId: string;
}

export interface ManualReviewTransport {
  submit_intake(input: {
    intake_id: string;
    run_id: string;
    product_id: string;
    prospect_id: string;
    review_scope: string;
    required_info: Record<string, unknown>;
  }): Promise<{ accepted: true; status: 'pending_review'; intake_id: string }>;
  check_review_status(input: { intake_id: string }): Promise<{
    intake_id: string;
    status: ManualReviewStatus;
    note?: string;
  }>;
}

export class SandboxManualReviewTransport implements ManualReviewTransport {
  public submitCalls = 0;
  public statusCalls = 0;
  private readonly statuses = new Map<string, ManualReviewStatus>();
  private failSubmitCount = 0;
  private invalidStatusForIntake: string | null = null;

  injectFailSubmit(times: number): void {
    if (!Number.isInteger(times) || times < 0) {
      throw new Error('Sandbox manual-review submit failures must be a non-negative integer.');
    }
    this.failSubmitCount = times;
  }

  injectInvalidStatus(intakeId: string): void {
    this.invalidStatusForIntake = intakeId;
  }

  advanceStatus(intakeId: string, status: 'approved' | 'rejected' | 'failed'): void {
    if (!this.statuses.has(intakeId)) {
      throw new Error(`Manual review intake "${intakeId}" was not submitted.`);
    }
    this.statuses.set(intakeId, status);
  }

  async submit_intake(input: {
    intake_id: string;
    run_id: string;
    product_id: string;
    prospect_id: string;
    review_scope: string;
    required_info: Record<string, unknown>;
  }): Promise<{ accepted: true; status: 'pending_review'; intake_id: string }> {
    this.submitCalls += 1;
    if (this.failSubmitCount > 0) {
      this.failSubmitCount -= 1;
      throw new Error('Transient sandbox manual-review outage.');
    }
    this.statuses.set(input.intake_id, 'pending_review');
    return {
      accepted: true,
      status: 'pending_review',
      intake_id: input.intake_id
    };
  }

  async check_review_status(input: { intake_id: string }): Promise<{
    intake_id: string;
    status: ManualReviewStatus;
    note?: string;
  }> {
    this.statusCalls += 1;
    if (this.invalidStatusForIntake === input.intake_id) {
      this.invalidStatusForIntake = null;
      return { intake_id: input.intake_id, status: 'not-a-real-status' as ManualReviewStatus };
    }
    const status = this.statuses.get(input.intake_id);
    if (!status) throw new Error(`Manual review intake not found: ${input.intake_id}`);
    return { intake_id: input.intake_id, status };
  }
}

export class ManualReviewDeliveryClient {
  constructor(
    private readonly opDb: OperatorDatabase,
    private readonly transport: ManualReviewTransport
  ) {}

  async submitIntake(input: ManualReviewSubmitInput): Promise<{
    intake: ManualReviewIntake;
    deduplicated: boolean;
  }> {
    if (input.product.deliveryChannel.type !== 'manual_review_service') {
      throw new Error(`Product "${input.product.id}" is not configured for manual review delivery.`);
    }
    if (!input.runId.trim()) throw new Error('Manual review runId must not be blank.');
    if (!input.prospectId.trim()) throw new Error('Manual review prospectId must not be blank.');
    if (!input.approvalId.trim()) throw new Error('Manual review requires a recorded owner approvalId.');
    if (!input.reviewScope.trim()) throw new Error('Manual review scope must not be blank.');
    if (Object.keys(input.requiredInfo).length === 0) {
      throw new Error('Manual review requiredInfo must not be empty.');
    }

    const intakeId = input.intakeId ?? `review-${crypto.randomUUID()}`;
    const idempotencyKey = deriveIdempotencyKey({
      namespace: 'manual_review',
      actionKind: 'submit_review_intake',
      targetId: input.prospectId,
      logicalId: intakeId,
      version: input.product.version
    });
    const now = new Date().toISOString();

    const outcome = await this.opDb.executeOnce<{ accepted: boolean; status: ManualReviewStatus }>({
      idempotencyKey,
      actionKind: 'submit_review_intake',
      targetId: intakeId,
      perform: async () => {
        const submitted = await this.transport.submit_intake({
          intake_id: intakeId,
          run_id: input.runId,
          product_id: input.product.id,
          prospect_id: input.prospectId,
          review_scope: input.reviewScope,
          required_info: input.requiredInfo
        });
        if (!submitted.accepted || submitted.status !== 'pending_review' || submitted.intake_id !== intakeId) {
          throw new Error('Manual review service returned an invalid submit_intake response.');
        }
        return {
          result: { accepted: true, status: 'pending_review' },
          externalRef: submitted.intake_id
        };
      },
      reconcile: async () => {
        try {
          const status = await this.transport.check_review_status({ intake_id: intakeId });
          if (status.intake_id !== intakeId || !['pending_review', 'approved', 'rejected', 'failed'].includes(status.status)) {
            return { found: false };
          }
          return {
            found: true,
            externalRef: status.intake_id,
            result: { accepted: true, status: status.status }
          };
        } catch {
          return { found: false };
        }
      }
    });

    this.opDb.db
      .prepare(
        `INSERT INTO manual_review_intakes (
          intake_id, idempotency_key, product_id, product_version, prospect_id,
          approval_id, review_scope, required_info_json, status, external_ref,
          last_error, submitted_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT(intake_id) DO UPDATE SET
          status = excluded.status,
          external_ref = excluded.external_ref,
          updated_at = excluded.updated_at`
      )
      .run(
        intakeId,
        idempotencyKey,
        input.product.id,
        input.product.version,
        input.prospectId,
        input.approvalId,
        input.reviewScope,
        JSON.stringify(input.requiredInfo),
        outcome.result.status,
        outcome.result.accepted ? intakeId : null,
        now,
        now
      );

    return {
      intake: this.getIntake(intakeId)!,
      deduplicated: outcome.deduplicated
    };
  }

  getIntake(intakeId: string): ManualReviewIntake | undefined {
    const row = this.opDb.db
      .prepare('SELECT * FROM manual_review_intakes WHERE intake_id = ?')
      .get(intakeId) as
      | {
          intake_id: string;
          idempotency_key: string;
          product_id: string;
          product_version: string;
          prospect_id: string;
          approval_id: string;
          review_scope: string;
          required_info_json: string;
          status: ManualReviewStatus;
          external_ref: string | null;
          last_error: string | null;
          submitted_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      intakeId: row.intake_id,
      idempotencyKey: row.idempotency_key,
      productId: row.product_id,
      productVersion: row.product_version,
      prospectId: row.prospect_id,
      approvalId: row.approval_id,
      reviewScope: row.review_scope,
      requiredInfo: JSON.parse(row.required_info_json) as Record<string, unknown>,
      status: row.status,
      externalRef: row.external_ref,
      lastError: row.last_error,
      submittedAt: row.submitted_at,
      updatedAt: row.updated_at
    };
  }

  listIntakes(prospectId?: string): ManualReviewIntake[] {
    const rows = prospectId
      ? this.opDb.db.prepare('SELECT * FROM manual_review_intakes WHERE prospect_id = ? ORDER BY submitted_at ASC, intake_id ASC').all(prospectId)
      : this.opDb.db.prepare('SELECT * FROM manual_review_intakes ORDER BY submitted_at ASC, intake_id ASC').all();
    return (rows as Array<{ intake_id: string }>).map((row) => this.getIntake(row.intake_id)!);
  }

  async checkStatus(intakeId: string): Promise<ManualReviewIntake> {
    const existing = this.getIntake(intakeId);
    if (!existing) throw new Error(`Manual review intake not found: ${intakeId}`);
    const status = await this.transport.check_review_status({ intake_id: intakeId });
    if (status.intake_id !== intakeId || !['pending_review', 'approved', 'rejected', 'failed'].includes(status.status)) {
      throw new Error(`Manual review service returned an invalid status response for "${intakeId}".`);
    }
    const updatedAt = new Date().toISOString();
    this.opDb.db
      .prepare(
        `UPDATE manual_review_intakes
         SET status = ?, last_error = NULL, updated_at = ?
         WHERE intake_id = ?`
      )
      .run(status.status, updatedAt, intakeId);
    return this.getIntake(intakeId)!;
  }
}
