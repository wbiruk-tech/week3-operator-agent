# Northstar Integration Contract Audit

## Scope and method

This was a read-only local investigation. It did not modify implementation,
configuration, credentials, databases, or data. It did not contact SimHours,
Relay, Factory, OpenRouter, or any external service.

The following local sources were inspected:

- `README.md`
- `FINAL_VALIDATION_REPORT.md`
- `docs/ASSIGNMENT_REQUIREMENTS.md`
- `docs/PRODUCT_DELIVERY.md`
- `docs/CLAIMS.md`
- `docs/FAILURES.md`
- `docs/RULES.md`
- `docs/ARCHITECTURE.md`
- `docs/EVALUATION.md`
- `config/settings.example.json`
- `.env.example`
- `src/integrations/factory_delivery.ts`
- `src/integrations/sandbox.ts`
- `src/integrations/relay_client.ts`
- `src/integrations/relay_runtime.ts`
- `src/integrations/relay_worker.ts`
- `src/integrations/operator_tools.ts`
- `src/integrations/manual_review_delivery.ts`
- `src/integrations/simhours_adapter.ts`
- `src/persistence/relay_crypto.ts`
- `src/persistence/factory_endpoint_store.ts`
- `registries/products/halden-trail-delivery-harness.json`
- `registries/products/spec-architecture-readiness-review.json`
- `registries/agents/pilot-delivery.json`
- Integration, client, worker, persistence, policy, registry, and manual-review tests.
- Local Git history and local supplied kickoff text under the session workspace.

## Contract sources found

### 1. Friday SimHours / Friday Operator

There is no released Friday contract in the project.

The only local evidence is:

- `src/integrations/simhours_adapter.ts:1-48`, which deliberately refuses every
  method with `UnverifiedContractError`.
- `config/settings.example.json:25-29`, which marks SimHours as
  `not_configured_pending_friday_contract`.
- `.env.example:30-33`, which lists placeholder Friday environment names but
  explicitly says not to populate them until the live contract is inspected.
- `docs/ASSIGNMENT_REQUIREMENTS.md:71`, which marks Friday contract work as
  pending.

The assignment matrix mentions an official PDF, but no PDF or other Friday
contract document is present in the project or Git history. A locally supplied
kickoff/transcript mentions the Week 3 project at a high level. It does not
contain endpoint paths, authentication, tool names, request schemas, response
schemas, error codes, retry rules, or idempotency requirements.

Git history contains:

- `143a1af`: introduction of `SimHoursOperatorStub`.
- `f91cc18`: test proving every stub method refuses.

No commit in local history adds a released contract document or live adapter.

### 2. Relay / Factory Endpoint transport

Northstar has a tested implementation of generic Relay MCP operations:

- `endpoint_inbox_next`
- `endpoint_inbox_ack`
- `endpoint_reply`

Evidence:

- `src/integrations/relay_client.ts:952-985`: operation arguments.
- `src/integrations/relay_client.ts:897-900`: HTTPS URL and bearer auth.
- `src/integrations/relay_worker.ts:300-370`: polling and retry loop.
- `src/integrations/relay_worker.ts:414-590`: leases, ACK, reply, and recovery.
- `test/relay_client.test.ts:36-57`: mocked bearer/operation test.

The environment names are:

- `SIMHOURS_RELAY_URL`
- `SIMHOURS_RELAY_KEY`
- `SIMHOURS_STORAGE_KEY`

These names and behavior are implementation-defined and are validated by local
tests. They are not proven to be identical to a released Relay contract.

The in-project Operator contract implementation defines:

- `describe`
- `start_session`
- `deliver`
- `status`
- `stop`

Evidence:

- `src/integrations/operator_tools.ts:240-266`.
- `test/operator_contract.test.ts:192-207` for `describe`.
- `test/operator_contract.test.ts:300-338` for safe mode.
- `test/operator_contract.test.ts:216-290` for idempotency and replay.

This is a locally implemented contract and test fixture. It does not prove that
the live SimHours Relay exposes the same tool names or schemas.

### 3. Factory Contract v1

The strongest in-project evidence is the TypeScript interface in
`src/integrations/factory_delivery.ts:13-68` and the Product 1 registry.

It declares:

- Contract version `1`
- `describe`
- `submit_order`
- `order_status`
- `deliver`

The implementation defines local request and response shapes for:

- `describe`
- `submit_order`
- `order_status`

However, `src/integrations/factory_delivery.ts:1-11` says the interface was
based on read-only inspection of a separate Week 2 project:
`src/front_door.ts`, `src/factory_tools.ts`, and `DESIGN.md`.

Those referenced Week 2 files are not available in this repository and the
delivery channel registry explicitly marks them `verified: false`.

Evidence:

- `registries/products/halden-trail-delivery-harness.json:104-114`.
- `test/workflow.test.ts:400-423`: sandbox pilot approval and submit sequence.
- `test/persistence.test.ts:249-339`: local crash/recovery behavior.
- `src/integrations/sandbox.ts:238-270`: mock `describe` response.
- `src/integrations/sandbox.ts:242-270`: mock order submit/status behavior.

The sandbox transport is authoritative only for the Northstar mock, not for
Factory.

### 4. Manual-review service

Product 2 declares `manual_review_service`, contract version `1`, and only:

- `submit_review_intake`
- `check_review_status`

Evidence:

- `registries/products/spec-architecture-readiness-review.json:68-76`.
- `src/integrations/manual_review_delivery.ts:20-55`.
- `test/manual_review.test.ts:21-35`.

The implementation fields are locally invented for the mock lifecycle:

- `intake_id`
- `run_id`
- `product_id`
- `prospect_id`
- `review_scope`
- `required_info`
- `intake_id/status`

The mock does not represent an external contract. It is not supported by an
official HTTP/MCP document, request schema, response schema, error list, or
retry/idempotency specification.

## Contract evidence matrix

| Integration | Contract source found | Authoritative? | Version | Endpoint | Authentication | Request schema | Response schema | Errors/retries/idempotency | Callback/polling | Northstar implementation | Compatibility assessment | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Friday SimHours | `simhours_adapter.ts` refusal stub; matrix and env template | No | Not found | Not found | Not found | Not found | Not found | Not found | Not found | `SimHoursOperatorStub` refuses all methods | Cannot validate any live request or response | NOT FOUND |
| Relay inbox transport | Source implementation and mocked Relay tests | Not established as external authority | Local assumptions; no live version | `SIMHOURS_RELAY_URL` documented only as an environment name | Bearer `SIMHOURS_RELAY_KEY` | `wait_s`, `message_id`, `output/error` | MCP `content`/`structuredContent` handling plus local parsing | Local classifications and bounded retries; external error codes not verified | Poll `endpoint_inbox_next`, ACK, reply | `RelayClient`, `RelayWorker`, encrypted `FactoryEndpointStore` | Mocked handshake and tool names need live contract verification | PARTIALLY DOCUMENTED |
| Operator contract over Relay | `operator_tools.ts`, `test/operator_contract.test.ts` | Not established for live SimHours | Local contract `1` | Delivered through the Relay URL | World credentials are separate; Relay auth is bearer | `describe`, `start_session`, `deliver`, `status`, `stop` schemas in source | Local `{output}`/`{error:{code,message}}` envelopes | Stable local error codes and idempotency claim states | Relay inbox/reply; not an external published callback contract | `createOperatorContractService` | Live compatibility requires an external contract and live registration | PARTIALLY DOCUMENTED |
| Factory | Local TypeScript interface, registry, read-only-inspected Week 2 reference claims | No official external document available | Factory Contract v1 / `1` in local code | `HALDEN_FACTORY_MCP_URL` registry name only | Submit input includes `world.factory_token`, `world.app_token`, `world.mcp_url`, but live meaning is unverified | `describe`, `submit_order`, `order_status` local shapes | Local acceptance/status structures | Local executeOnce reconciliation and `order_status`; external retry/error semantics unknown | `order_status` polling/reconciliation | `FactoryDeliveryClient`, `SandboxDeliveryTransport` | No live MCP endpoint or HTTP/transport validation | PARTIALLY DOCUMENTED |
| Manual review | Product registry plus new local mock implementation | No | Registry/mock `1` | No live endpoint | No live authentication requirement is known | Locally defined intake fields | Locally defined statuses | Locally defined idempotency and duplicate protection; external errors/retries unknown | Local `check_review_status` polling only | `ManualReviewDeliveryClient`, `SandboxManualReviewTransport` | Not compatible with any verified live service because none is defined | MOCK ONLY |
| OpenRouter | Provider adapter and tests | Adapter is local; live provider contract not exercised | Not in assignment scope | `.env.example` has a configurable base URL | `OPENROUTER_API_KEY` bearer header | Current model adapter payload | Choice/tool-call parsing | Missing-key failure is implemented; live usage/error behavior unverified | HTTP completion call, no callback | `OpenRouterProvider` | Runtime rejects or does not establish reliable live structured tool execution | PARTIALLY DOCUMENTED |

## Detailed incompatibility assessment

### Friday SimHours

No adapter should be enabled. The `SimHoursOperatorStub` is fail-safe and there
is no evidence that the environment names or method names in `.env.example`
belong to the released contract.

### Relay

The Relay client is compatible with the local mock tests, but live compatibility
is unverified:

- HTTPS validation is stricter than HTTP and rejects URLs containing credentials.
- Authentication is implemented as `Authorization: Bearer <key>`.
- Poll wait is capped at 25 seconds.
- Request timeout and retry behavior are local values, not externally documented.
- The inbox parser expects `item.message_id` in text JSON or matching
  `structuredContent.item` forms.
- Successful and malformed response shapes are not confirmed by an external
  contract.
- Permanent/permanent HTTP, MCP, timeout, and transport error mappings are
  implementation choices.

Before live connection testing, the external Relay contract must confirm URL,
transport protocol, tool names, arguments, inbox envelope, ACK/reply response
shapes, authentication scheme, error formats, polling limits, leases, and retry
guidance.

### Factory

The local Factory interface contains a plausible read-only-inspected contract,
but the source is not present:

- `world.mcp_url`, `factory_token`, `app_token`, and `expires_at` are required
  locally, but live semantics are not verified.
- `submit_order` and `order_status` tool names may be compatible with the Week 2
  source only if the live contract matches that source exactly.
- `deliver` is declared in the registry but not implemented by
  `FactoryDeliveryClient`.
- Local retry logic does not prove live HTTP status or error semantics.
- There is no proof that an order ID is accepted as an external idempotency key
  or that `order_status` reconciliation is supported exactly as implemented.

Before a live order, obtain the official Factory contract and a live mock/test
endpoint.

### Manual review

The manual-review implementation is self-contained and local. It cannot be
called live safely because:

- The external endpoint is unknown.
- Authentication is unknown.
- Submission and status operation transport is unknown.
- Request/response field names are unknown.
- Status values may differ.
- Error codes and retry rules are unknown.
- External idempotency semantics are unknown.
- Callback support is unknown.
- The live reviewer outcome source is unknown.

## Risks

1. A live Relay URL or key could be misinterpreted as a verified configuration.
2. The Relay inbox parser could discard a valid live response with a different
   envelope or structured-content shape.
3. Factory `submit_order` could duplicate or misidentify an external order if
   live idempotency semantics differ.
4. An interrupted Factory submit could be misclassified as accepted or failed
   if `order_status` semantics differ.
5. Manual-review mock statuses could be mistaken for real human review outcomes.
6. The `.env.example` Friday names could be mistaken for released fields.
7. OpenRouter live tool-calling behavior could differ from the mock/provider tests.

## Exact information needed from the SimHours/Factory team

The team must provide, in official published or signed documentation:

- Contract name and exact version.
- Friday/SimHours/Relay endpoints.
- Authentication scheme and credential rotation.
- MCP Streamable HTTP handshake details.
- Exact Relay tool names and JSON schemas.
- Inbox, ACK, reply, and empty-inbox response examples.
- Operator `describe/start_session/deliver/status/stop` schemas, if applicable.
- Factory `describe/submit_order/order_status/deliver` schemas.
- Exact required and optional fields.
- Exact response fields and terminal status values.
- Official error objects and stable error codes.
- HTTP/MCP status handling.
- Timeout and retry guidance.
- Idempotency key/header/field semantics.
- Duplicate and conflict behavior.
- Crash and reconciliation guidance.
- Callback or polling requirements.
- Practice/graded environment isolation and authorization requirements.

## Recommended safe future sequence

1. Obtain and store the authoritative external documents in the repository.
2. Verify endpoints, authentication, and contract version through read-only
   `describe` or health operations.
3. Add contract-specific schema validation offline.
4. Add mocked live-style contract tests.
5. Run Relay connection-only tests with no inbox or transaction handlers.
6. Run a no-side-effect Factory `describe` test.
7. Run a no-side-effect status/poll test.
8. Obtain explicit approval before any practice or transaction.
9. Run a reversible sandbox or practice submission if the contract provides one.
10. Only then test an approved live Factory order or manual-review submission.

## Questions requested

### 1. Is Northstar ready for a live connection test?

**NO.** HTTPS and bearer-envelope code exists and has mock tests, but the live
Relay endpoint, transport contract, tool schemas, and authentication behavior
have not been supplied or verified.

### 2. Is Northstar ready to submit a live Factory order?

**NO.** The local sandbox client is not sufficient evidence of live Factory
compatibility. The live contract, endpoint, authentication, idempotency, error,
and status semantics are missing.

### 3. Is Northstar ready for a live manual-review submission?

**NO.** Product 2's implementation is a local SQLite/mock workflow only.

### 4. What is the single most important missing contract?

The **authoritative live SimHours/Relay/Friday Operator contract** is the single
most important missing artifact. It governs connection, authentication, inbox,
ACK, reply, idempotency, and event delivery behavior.

### 5. What must be done before any live transaction?

Obtain the signed/published external contracts, verify them offline against
schema and authentication requirements, implement contract-specific adapters,
run a read-only connection/status check, and receive explicit authorization
before any practice or live transaction.
