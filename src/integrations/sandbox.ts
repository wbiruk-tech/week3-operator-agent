/**
 * Pure local sandbox integrations (mail, calendar, and mock Factory Contract v1 delivery).
 *
 * STRICT GUARANTEE: zero network egress. Never calls `fetch`, HTTP, SMTP, or any external host.
 */

import crypto from 'node:crypto';
import {
  OperatorDatabase,
  SandboxMessageRecord
} from '../persistence';
import {
  FactoryContractV1Transport,
  FactoryDescribeResponse,
  FactoryOrderState,
  FactoryOrderStatusResponse,
  FactorySubmitOrderInput,
  FactorySubmitOrderResponse
} from './factory_delivery';

export interface SandboxEmail {
  id: string;
  prospectId: string;
  to: string;
  from: string;
  subject: string;
  body: string;
  status: 'draft' | 'sent' | 'received' | 'blocked';
  productVersion?: string;
  ownerVersion?: string;
  idempotencyKey?: string;
  createdAt: string;
}

export interface SandboxCallBooking {
  id: string;
  prospectId: string;
  contactEmail: string;
  slotIso: string;
  productId: string;
  notes: string;
  qualified: boolean;
  createdAt: string;
}

export interface SandboxCalendarCounts {
  totalBookings: number;
  uniqueProspectsBooked: number;
  qualifiedProspectsBooked: number;
}

export class SandboxMailService {
  constructor(private readonly opDb: OperatorDatabase) {}

  private toSandboxEmail(message: SandboxMessageRecord): SandboxEmail {
    if (message.status === 'pending_approval') {
      throw new Error(`Cannot expose pending-approval message "${message.id}" as a sandbox email.`);
    }
    return {
      id: message.id,
      prospectId: message.prospectId,
      to: message.to,
      from: message.from,
      subject: message.subject,
      body: message.body,
      status: message.status,
      productVersion: message.productVersion,
      ownerVersion: message.ownerVersion,
      idempotencyKey: message.idempotencyKey,
      createdAt: message.createdAt
    };
  }

  draft(input: Omit<SandboxEmail, 'id' | 'status' | 'createdAt'> & { createdAt?: string }): SandboxEmail {
    return this.toSandboxEmail(this.opDb.createSandboxDraft({
      prospectId: input.prospectId,
      to: input.to,
      from: input.from,
      subject: input.subject,
      body: input.body,
      productVersion: input.productVersion,
      ownerVersion: input.ownerVersion,
      idempotencyKey: input.idempotencyKey,
      createdAt: input.createdAt
    }));
  }

  send(input: {
    prospectId: string;
    to: string;
    from: string;
    subject: string;
    body: string;
    productVersion?: string;
    ownerVersion?: string;
    idempotencyKey: string;
    createdAt?: string;
  }): { email: SandboxEmail; deduplicated: boolean } {
    const result = this.opDb.sendSandboxMessage({
      prospectId: input.prospectId,
      to: input.to,
      from: input.from,
      subject: input.subject,
      body: input.body,
      productVersion: input.productVersion,
      ownerVersion: input.ownerVersion,
      idempotencyKey: input.idempotencyKey,
      createdAt: input.createdAt
    });
    return {
      email: this.toSandboxEmail(result.email),
      deduplicated: result.deduplicated
    };
  }

  recordInbound(input: {
    id?: string;
    prospectId: string;
    from: string;
    to: string;
    subject: string;
    body: string;
    createdAt?: string;
  }): SandboxEmail {
    return this.toSandboxEmail(this.opDb.recordSandboxInbound({
      id: input.id,
      prospectId: input.prospectId,
      to: input.to,
      from: input.from,
      subject: input.subject,
      body: input.body,
      createdAt: input.createdAt
    }));
  }

  listAll(): SandboxEmail[] {
    return this.opDb.listSandboxMessages()
      .filter((message) => message.status !== 'pending_approval')
      .map((message) => this.toSandboxEmail(message));
  }

  listSentForProspect(prospectId: string): SandboxEmail[] {
    return this.opDb.listSandboxMessagesForProspect(prospectId)
      .filter((message) => message.status === 'sent')
      .map((message) => this.toSandboxEmail(message));
  }
}

export class SandboxCalendarService {
  private readonly bookings: SandboxCallBooking[] = [];

  constructor(private readonly opDb?: OperatorDatabase) {}

  book(input: {
    id?: string;
    prospectId: string;
    contactEmail: string;
    slotIso: string;
    productId: string;
    notes?: string;
    qualified?: boolean;
  }): { booking: SandboxCallBooking; deduplicated: boolean } {
    if (this.opDb) {
      const result = this.opDb.createSandboxCallBooking(input);
      return { booking: result.booking, deduplicated: result.deduplicated };
    }

    const existing = this.bookings.find(
      (b) => b.prospectId === input.prospectId && b.slotIso === input.slotIso
    );
    if (existing) {
      return { booking: existing, deduplicated: true };
    }
    const booking: SandboxCallBooking = {
      id: `cal-${crypto.randomUUID()}`,
      prospectId: input.prospectId,
      contactEmail: input.contactEmail,
      slotIso: input.slotIso,
      productId: input.productId,
      notes: input.notes ?? '',
      qualified: input.qualified === true,
      createdAt: new Date().toISOString()
    };
    this.bookings.push(booking);
    return { booking, deduplicated: false };
  }

  listAll(): SandboxCallBooking[] {
    if (this.opDb) return this.opDb.listSandboxCallBookings();
    return [...this.bookings];
  }

  countUniqueProspectsBooked(): number {
    if (this.opDb) return this.opDb.getSandboxCallBookingCounts().uniqueProspectsBooked;
    return new Set(this.listAll().map((b) => b.prospectId)).size;
  }

  countUniqueQualifiedProspectsBooked(): number {
    if (this.opDb) return this.opDb.countUniqueQualifiedProspectsBooked();
    return new Set(this.bookings.filter((booking) => booking.qualified).map((b) => b.prospectId)).size;
  }

  getCounts(): SandboxCalendarCounts {
    if (this.opDb) return this.opDb.getSandboxCallBookingCounts();
    return {
      totalBookings: this.bookings.length,
      uniqueProspectsBooked: this.countUniqueProspectsBooked(),
      qualifiedProspectsBooked: this.countUniqueQualifiedProspectsBooked()
    };
  }
}

/**
 * Pure local in-memory mock implementing Factory Contract v1 for offline testing.
 * Supports fault injection (e.g., failing AFTER accepting) to prove order_status reconciliation.
 */
export class SandboxDeliveryTransport implements FactoryContractV1Transport {
  private readonly orders = new Map<string, FactoryOrderStatusResponse>();
  public submitCalls = 0;
  public statusCalls = 0;
  private failAfterAcceptOnceForOrderId: string | null = null;
  private failBeforeAcceptCount = 0;

  injectFailAfterAcceptOnce(orderId: string): void {
    this.failAfterAcceptOnceForOrderId = orderId;
  }

  injectFailBeforeAccept(times: number): void {
    this.failBeforeAcceptCount = times;
  }

  advanceOrderState(orderId: string, state: FactoryOrderState, note?: string): void {
    const existing = this.orders.get(orderId);
    if (!existing) throw new Error(`Order not found in sandbox transport: ${orderId}`);
    this.orders.set(orderId, { ...existing, state, note });
  }

  async describe(): Promise<FactoryDescribeResponse> {
    return {
      contract_version: '1',
      name: 'northstar-sandbox-delivery',
      version: '1.0.0',
      repo_url: '',
      harnesses: ['sandbox-mock'],
      models: ['mock']
    };
  }

  async submit_order(input: FactorySubmitOrderInput): Promise<FactorySubmitOrderResponse> {
    this.submitCalls += 1;

    if (this.failBeforeAcceptCount > 0) {
      this.failBeforeAcceptCount -= 1;
      throw new Error('Transient sandbox outage before accepting order.');
    }

    if (!this.orders.has(input.order_id)) {
      this.orders.set(input.order_id, {
        order_id: input.order_id,
        state: 'queued',
        stage: 'accepted_in_sandbox',
        note: `Accepted order for ${input.client_name} (${input.product_id ?? 'unknown'}).`
      });
    }

    if (this.failAfterAcceptOnceForOrderId === input.order_id) {
      this.failAfterAcceptOnceForOrderId = null;
      throw new Error('Simulated crash/timeout AFTER external acceptance before local response commit.');
    }

    return {
      accepted: true,
      product_id: input.product_id,
      message: 'Order accepted and queued (sandbox).'
    };
  }

  async order_status(input: { order_id: string }): Promise<FactoryOrderStatusResponse> {
    this.statusCalls += 1;
    const found = this.orders.get(input.order_id);
    if (!found) {
      throw new Error(`Order not found: ${input.order_id}`);
    }
    return found;
  }
}
