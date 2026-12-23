/**
 * Verified Factory Contract v1 client adapter (read-only inspected from Week 2
 * `src/front_door.ts` and `src/factory_tools.ts`).
 *
 * Notice:
 * - Does NOT invent Friday SimHours Operator Agent tools.
 * - Uses injectable `FactoryContractV1Transport` so local sandbox tests run completely
 *   offline with zero network egress.
 * - `submitPilotWithRecovery()` pairs `OperatorDatabase.executeOnce()` with
 *   `reconcile()` querying back via `transport.order_status({ order_id })`.
 */

import { deriveIdempotencyKey, OperatorDatabase } from '../persistence';
import { ProductRecord } from '../registries';

export interface FactoryDescribeResponse {
  contract_version: '1';
  name: string;
  version: string;
  repo_url: string;
  harnesses: string[];
  models: string[];
}

export interface FactorySubmitOrderInput {
  order_id: string;
  run_id: string;
  kind: 'new_product' | 'change';
  client_name: string;
  request_text: string;
  world: {
    mcp_url: string;
    factory_token: string;
    app_token: string;
    expires_at: string;
  };
  virtual_now: string;
  product_id?: string;
}

export interface FactorySubmitOrderResponse {
  accepted: boolean;
  product_id?: string;
  message?: string;
}

export type FactoryOrderState =
  | 'queued'
  | 'discovering'
  | 'building'
  | 'testing'
  | 'deploying'
  | 'live'
  | 'failed';

export interface FactoryOrderStatusResponse {
  order_id: string;
  state: FactoryOrderState;
  stage?: string;
  note?: string;
  release?: string;
}

export interface FactoryContractV1Transport {
  describe(): Promise<FactoryDescribeResponse>;
  submit_order(input: FactorySubmitOrderInput): Promise<FactorySubmitOrderResponse>;
  order_status(input: { order_id: string }): Promise<FactoryOrderStatusResponse>;
}

export interface PilotOrderRequest {
  orderId: string;
  runId: string;
  prospectId: string;
  clientName: string;
  product: ProductRecord;
  approvalId: string;
  requestText: string;
  virtualNow: string;
  world: FactorySubmitOrderInput['world'];
}

export interface PilotOrderSubmissionResult {
  orderId: string;
  idempotencyKey: string;
  state: FactoryOrderState | 'accepted_local';
  accepted: boolean;
  deduplicated: boolean;
  reconciledViaOrderStatus: boolean;
  message?: string;
}

function validatePilotRequest(req: PilotOrderRequest): void {
  if (!req.orderId.trim()) throw new Error('Pilot order requires non-empty orderId.');
  if (!req.runId.trim()) throw new Error('Pilot order requires non-empty runId.');
  if (!req.approvalId.trim()) throw new Error('Pilot order requires recorded owner approvalId.');
  if (!req.clientName.trim()) throw new Error('Pilot order requires non-empty clientName.');
  if (!req.requestText.trim()) throw new Error('Pilot order requires non-empty requestText.');
  if (!req.virtualNow.trim()) throw new Error('Pilot order requires virtualNow ISO timestamp.');
  if (!req.world.mcp_url.trim()) throw new Error('Pilot order requires world.mcp_url.');
}

export class FactoryDeliveryClient {
  constructor(
    private readonly opDb: OperatorDatabase,
    private readonly transport: FactoryContractV1Transport
  ) {}

  /**
   * Submits a pilot order safely through the registered product's delivery channel.
   *
   * On crash recovery (`started` / `failed_unknown_external`), `reconcile()` queries
   * the delivery channel via `order_status({ order_id })` before deciding whether to
   * retry — preventing duplicate pilot submissions.
   */
  async submitPilotWithRecovery(req: PilotOrderRequest): Promise<PilotOrderSubmissionResult> {
    validatePilotRequest(req);

    const idempotencyKey = deriveIdempotencyKey({
      namespace: 'pilot_delivery',
      actionKind: 'submit_order',
      targetId: req.prospectId,
      logicalId: req.orderId,
      version: req.product.version
    });

    const now = new Date().toISOString();
    this.opDb.db
      .prepare(
        `INSERT OR IGNORE INTO delivery_orders (
          order_id, idempotency_key, product_id, product_version, prospect_id,
          approval_id, channel_type, state, payload_json, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)`
      )
      .run(
        req.orderId,
        idempotencyKey,
        req.product.id,
        req.product.version,
        req.prospectId,
        req.approvalId,
        req.product.deliveryChannel.type,
        JSON.stringify({ clientName: req.clientName, requestText: req.requestText }),
        now,
        now
      );

    const outcome = await this.opDb.executeOnce<{
      accepted: boolean;
      state: FactoryOrderState;
      message?: string;
    }>({
      idempotencyKey,
      actionKind: 'submit_order',
      targetId: req.orderId,
      perform: async () => {
        this.opDb.db
          .prepare('UPDATE delivery_orders SET attempts = attempts + 1, updated_at = ? WHERE order_id = ?')
          .run(new Date().toISOString(), req.orderId);

        const submitted = await this.transport.submit_order({
          order_id: req.orderId,
          run_id: req.runId,
          kind: 'new_product',
          client_name: req.clientName,
          request_text: req.requestText,
          world: req.world,
          virtual_now: req.virtualNow,
          product_id: req.product.id
        });
        const status: FactoryOrderState = submitted.accepted ? 'queued' : 'failed';
        return {
          result: { accepted: submitted.accepted, state: status, message: submitted.message },
          externalRef: req.orderId
        };
      },
      reconcile: async () => {
        // Explicit reconciliation via Factory Contract v1 `order_status`.
        try {
          const status = await this.transport.order_status({ order_id: req.orderId });
          if (status && status.order_id === req.orderId) {
            return {
              found: true,
              externalRef: status.order_id,
              result: {
                accepted: status.state !== 'failed',
                state: status.state,
                message: status.note ?? `Reconciled via order_status (${status.state}).`
              }
            };
          }
          return { found: false };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/not found/i.test(msg)) {
            return { found: false };
          }
          throw err;
        }
      }
    });

    this.opDb.db
      .prepare(
        `UPDATE delivery_orders
         SET state = ?, external_order_ref = ?, last_error = NULL, updated_at = ?
         WHERE order_id = ?`
      )
      .run(outcome.result.state, req.orderId, new Date().toISOString(), req.orderId);

    return {
      orderId: req.orderId,
      idempotencyKey,
      state: outcome.result.state,
      accepted: outcome.result.accepted,
      deduplicated: outcome.deduplicated,
      reconciledViaOrderStatus: outcome.reconciled,
      message: outcome.result.message
    };
  }

  async trackOrderStatus(orderId: string): Promise<FactoryOrderStatusResponse> {
    const status = await this.transport.order_status({ order_id: orderId });
    this.opDb.db
      .prepare('UPDATE delivery_orders SET state = ?, updated_at = ? WHERE order_id = ?')
      .run(status.state, new Date().toISOString(), orderId);
    return status;
  }
}
