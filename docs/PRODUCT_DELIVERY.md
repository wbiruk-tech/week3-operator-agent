# Product Delivery and Review

## Product 1: Halden Trail Delivery Harness

Product 1 remains `development_candidate` and uses
`factory_contract_v1`, contract version `1`. Its registered operations are
`describe`, `submit_order`, `order_status`, and `deliver`.

Northstar currently provides a read-only-inspected, injectable sandbox/Factory-shaped
client. It persists pilot order state and idempotency and reconciles uncertain
outcomes through `order_status`. The live service is unverified:

- No live endpoint was configured or called.
- No live credentials or authentication response was verified.
- No live submission or delivery outcome is claimed.

Prospect acceptance and owner approval remain required. The kill switch and
policy engine remain in front of `submit_pilot_order`.

## Product 2: Spec & Architecture Readiness Review

Product 2 is `sandbox_active` and uses `manual_review_service`, contract version
`1`. Its registered operations are:

- `submit_review_intake`
- `check_review_status`

These names identify the local sandbox lifecycle documented by the registry.
No authoritative external manual-review HTTP/MCP contract was found in the
repository. Therefore, no guessed external adapter or live endpoint is
implemented.

The local lifecycle requires:

- A suitable, contact-approved prospect.
- Prospect consent, recorded by `markReviewAccepted`.
- Required review-intake information and a non-empty scope.
- A separately approved owner decision.
- A local or mock human-review status transition.

The local service stores the intake and status in SQLite. Duplicate
`submit_review_intake` calls reuse the durable idempotency key and do not create
a second local intake. Restart restores the intake. Status checks only accept
`pending_review`, `approved`, `rejected`, or `failed`.

The implementation does not invent a human-review outcome. A status remains
`pending_review` until the local mock advances or rejects it. External review
completion is unverified.

## Routing separation

`submit_pilot_order` is valid only for `factory_contract_v1`. It rejects
manual-review products.

`submit_review_intake` and `check_review_status` are valid only for
`manual_review_service`. They reject factory/pilot products.

The same pilot specialist executes the registered tools, but product routing,
policy checks, and handler validation prevent one product from executing the
other product's operations.

## Authority and external contract status

The repository contains:

- A read-only-inspected Factory contract-shaped interface with `submit_order`
  and `order_status`.
- A registry declaration for `manual_review_service` and two operation names.
- An explicit Friday SimHours refusal stub.

It does not contain a complete authoritative manual-review or Friday SimHours
contract with endpoints, authentication, exact response/error schemas, retry
guidance, callbacks, or verified polling rules. These remain blockers. Local
Product 2 behavior is therefore mock/sandbox behavior only, not a live adapter.

Live SimHours health/contract verification is also unresolved. The local
Operator `describe` response has been updated to identify
`contract_version: "1.0.0"` and its local test passes, but that does not prove
that the live health service accepts the complete MCP or Relay reply envelope.
