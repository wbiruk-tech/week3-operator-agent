# Northstar Operator Agent — Claims Register

This register distinguishes repository implementation and deterministic local tests
from live operational evidence. A `supported` entry means code and, where stated,
test coverage exist in this repository; it does not mean the test was freshly run or
that a live service worked.

## 1. Agent roles and specialist delegation

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| The registry defines a Lead plus Research, Outreach, Conversation, and Pilot Delivery specialists. | **Supported** | `registries/agents/lead-operator.json`, `registries/agents/research.json`, `registries/agents/outreach.json`, `registries/agents/conversation.json`, `registries/agents/pilot-delivery.json`; `src/agents/workflow.ts`; `src/executor/executor.ts` | Registry presence does not establish real-LLM role quality or live customer outcomes. |
| The Lead delegates to registered specialists and receives specialist results. | **Supported** | `src/agents/workflow.ts`, `delegate_to_specialist` implementation; `test/e2e_delegation.test.ts` — `workflow: lead operator delegates to research specialist E2E`; `workflow: lead delegates to a specialist added through registry JSON` | Delegation tests use deterministic mocks and local workflow behavior, not real model reasoning or external prospect interactions. |
| Deterministic comparisons show when delegation is capability-beneficial or unnecessary overhead. | **Partially supported** | `test/e2e_delegation.test.ts` — `deterministic eval: delegation enables a specialist-only operation, not a real-LLM quality comparison`; `deterministic eval: simple task gains no correctness from delegation, not a real-LLM quality comparison` | These are controlled capability comparisons, not evidence that a real multi-agent system performs better or worse in general. |

## 2. Registry validation and data-only extensibility

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| Owner, product, and agent JSON are schema-validated and cross-references are checked. | **Supported** | `src/registries/schemas.ts`; `src/registries/loader.ts`; `test/registries.test.ts` — `registries: canonical bundle loads cleanly with owner, 2 products, and 5 concrete agents`; `registries: cross-reference check rejects unknown ownerId or unknown servingAgent`; `registries: supported product claim without evidenceRefs is rejected by schema` | Validation establishes structural validity, not the truth of any claim or live integration. |
| Product 2 and a new specialist record can be loaded as registry data and used with existing implementations. | **Supported** | `registries/products/spec-architecture-readiness-review.json`; `test/registries.test.ts` — `registries: Product 2 loads through the exact same agents as Product 1 (data-only extensibility)`; `test/e2e_delegation.test.ts` — `workflow: lead delegates to a specialist added through registry JSON` | Arbitrary new executable tools still require source handlers and are not proven to be data-only. |
| Registry inheritance preserves immutable safety restrictions. | **Supported** | `src/registries/loader.ts`; `registries/agents/base-prospect-facing.json`; `test/registries.test.ts` — `registries: all concrete agents inherit base immutable safety rules and protected context keys`; `registries: override lock rejects weakening a locked never-tier tool` | Tests prove registry merge/override behavior, not real-world attack resistance. |

## 3. Shared executor, context, and budgets

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| Lead and specialists use one shared executor implementation. | **Supported** | `src/executor/executor.ts`; `src/agents/workflow.ts`; `test/workflow.test.ts` — `workflow: end-to-end Product 1 and Product 2 share the exact same executor and agents` | This proves a shared code path in deterministic workflows; it does not prove live LLM tool execution. |
| Context assembly is registry-driven and preserves protected sources. | **Supported** | `src/context/assembler.ts`; `registries/agents/base-prospect-facing.json`; `test/executor.test.ts` — `context: enforces single source of truth, version tags, and excludeSources isolation`; `context: compaction drops oldest non-protected entries while preserving opt-outs and commitments` | Estimated token limits and source exclusion are implementation evidence, not provider-billed token or real-model evidence. |
| Agent turn, token, and cost budgets stop runs. | **Partially supported** | `src/executor/executor.ts`; `registries/agents/`; `test/executor.test.ts` — `executor: kill switch and budget limits stop execution immediately` | Mock/local tests cover budget checks; no measured live provider usage or real spend dataset exists. |

## 4. Scoped memory and persistence

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| Prospect, work, and business memory are persisted with scope and lineage. | **Supported** | `src/memory/store.ts`; `src/persistence/database.ts`; `test/persistence.test.ts` — `memory: deduplication, supersede lineage, forget non-protected, scoped access, and weekly snapshot` | The test verifies the snapshot-export capability. `memory/weekly/` contains no committed snapshot file, so no runtime-generated weekly snapshot is claimed. |
| Separate person and system memory scopes are implemented. | **Not implemented** | `src/memory/store.ts` exposes only `prospect`, `work`, and `business`; `registries/agents/*.json` declare only those scopes. | This is a MISSING assignment capability. It must not be described as satisfied by the three implemented scopes. |
| Opt-out and protected memory survive restart and cannot be forgotten or changed to false through the memory API. | **Supported** | `src/memory/store.ts`; `test/persistence.test.ts` — `memory: permanent opt-out cannot be forgotten or cleared, and survives restart` | The implementation preserves the historical opt-out and active prospect flag. It has no re-initiation API or workflow that clears the active flag. |
| SQLite persists the complete workflow state needed for restart recovery. | **Partially supported** | `src/persistence/database.ts`; `src/events/queue.ts`; `src/approvals/store.ts`; `test/persistence.test.ts`; `test/dispatcher.test.ts` | Calendar bookings are SQLite-backed and covered by restart/deduplication tests. The workflow rebuilds latest-inbound context from persisted sandbox-mail rows after restart; this is not an independent full conversation-state snapshot. Arbitrary interruption combinations remain unproven beyond the tested crash windows. |

## 5. Policy tiers, approvals, opt-outs, and kill switch

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| The owner rules implement `act`, `act_and_notify`, `wait_for_owner`, and `never`. | **Supported** | `registries/owners/alex-rivera.json`; `src/policy/engine.ts`; `src/executor/executor.ts`; `test/policy.test.ts` — R01/R02/R03, R04/R05/R08, R06/R07/R11, R09, and R10 tests; `test/executor.test.ts` — `executor: never policy denial blocks tool and terminates immediately without second turn`; `executor: wait_for_owner suspends with checkpoint and resumes cleanly on approve or deny` | Policy tests demonstrate local logic and deterministic tool decisions, not live safety in an unrestricted environment. |
| Pending approvals and checkpoints persist across restart and receive irreversible decisions. | **Supported** | `src/approvals/store.ts`; `src/agents/workflow.ts`; `src/index.ts`; `test/policy.test.ts` — `approvals + R12: durable SQLite queue survives restart and resumes executor once`; `test/dispatcher.test.ts` — `persistence: approval-paused event and approval survive restart`; `test/owner_controls.test.ts` — approval list, inspect, approval, rejection, and restart tests | Finalized external actions still require interruption reconciliation. |
| The file-backed kill switch stops execution and persists across restart. | **Supported** | `src/approvals/kill_switch.ts`; `src/executor/executor.ts`; `src/index.ts`; `test/executor.test.ts` — `executor: kill switch and budget limits stop execution immediately`; `test/owner_controls.test.ts` — pause, restart, queued-work, resume, and approval-pause tests | No measured stop-within-seconds benchmark or live multi-system coverage exists. |

## 6. Workflow recovery and idempotency

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| The SQLite event queue claims, completes, fails, and recovers due events. | **Supported** | `src/events/queue.ts`; `src/agents/workflow.ts`; `test/dispatcher.test.ts` — `dispatcher: durable event lifecycle claims and completes internally`; `dispatcher: graceful shutdown prevents new claims`; `dispatcher: graceful shutdown waits for in-flight event`; `persistence: approval-paused event and approval survive restart` | Tests use local fixtures and simulated restarts, not a live distributed worker fleet. |
| Approval-paused events are preserved and finalized approvals are not rerun. | **Supported** | `src/events/queue.ts`; `src/agents/workflow.ts`; `test/dispatcher.test.ts` — `persistence: approval-paused event and approval survive restart`; `dispatcher: finalized approval is not rerun after restart` | Reconciliation is limited to explicit indeterminate handling; it does not prove live external side-effect outcomes. |
| Sandbox mail and pilot operations use durable idempotency. | **Supported** | `src/persistence/database.ts`; `src/persistence/idempotency.ts`; `src/integrations/factory_delivery.ts`; `test/persistence-sandbox-mail.test.ts` — `sandbox mail service: messages and send idempotency survive database restart`; `sandbox mail database: send rollback removes both message and prospect count`; `test/workflow.test.ts` — `delivery reconcile: queries back via order_status after crash-after-accept with zero duplicate submit` | This proves sandbox-ledger and local reconciliation behavior only, not exactly-once effects at an external service. |

## 7. Goal tracking and outcome learning

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| Owner goal progress is calculated and boundary-tested. | **Supported for the local sandbox implementation** | `registries/owners/alex-rivera.json`; `src/pipeline/state_machine.ts`; `src/persistence/database.ts`; `src/agents/workflow.ts`; `test/workflow.test.ts`; `test/operations.test.ts` | The count uses persisted `sandbox_calendar_bookings` and distinct qualified prospects, with duplicate and restart tests. It does not independently prove real customer qualification or live market outcome. |
| Forecast recording, scoring, and owner-edit feedback APIs exist. | **Partially supported** | `src/agents/workflow.ts`; `src/memory/store.ts`; `test/workflow.test.ts` — `workflow: end-to-end Product 1 and Product 2 share the exact same executor and agents` calls `recordForecast`, `scoreForecast`, and `recordOwnerEditFeedback` | This combined test is not a dedicated forecast/outcome-learning suite. It does not prove automated campaign-to-outcome learning or behavior change. |
| Automated outcome-learning loop is implemented. | **Not implemented** | `src/agents/workflow.ts` exposes forecast scoring and owner-edit feedback APIs; `src/evaluation/` evaluates fixed scenarios but does not collect campaign outcomes or update behavior. | No automated capture-before-campaign, outcome-scoring, or feedback-driven policy update exists. |

## 8. Observability and cost tracking

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| Trace writing redacts secrets and summaries separate cost sources. | **Supported** | `src/observability/tracer.ts`; `src/persistence/database.ts`; `test/executor.test.ts` — `observability: JsonlTraceWriter redacts secrets and summarizeTraces separates cost sources`; redacted extracts in `traces/` | Sanitized practice/graded summaries are committed, but not the raw complete execution traces or billing records. Trace-reported costs are not account billing. |
| Per-prospect, per-agent, and per-day cost summaries are available. | **Supported** | `src/observability/tracer.ts`; `src/persistence/database.ts` | The primitives exist, but no backing live provider dataset or verified cost figures are committed. |

## 9. Product claims

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| Halden Trail is registered honestly as a development candidate with fictional sandbox pricing. | **Supported** | `registries/products/halden-trail-delivery-harness.json`; `docs/OFFER.md`; `test/registries.test.ts` — `registries: Product 1 (Halden Trail) stays honest about development_candidate status and unverified claims` | Registry and test status do not prove a working production service or live Factory delivery. |
| Spec & Architecture Readiness Review is a sandbox product with an unverified manual-review channel. | **Supported** | `registries/products/spec-architecture-readiness-review.json`; `docs/OFFER.md`; `test/registries.test.ts` — `registries: Product 2 loads through the exact same agents as Product 1 (data-only extensibility)` | It has no real client deliveries, turnaround benchmarks, or verified operational intake. |
| Halden Trail's live production or Friday delivery capability is available. | **Unverified** | `registries/products/halden-trail-delivery-harness.json`, including `HT-C04` and `deliveryChannel.verified: false`; `src/integrations/simhours_adapter.ts`; `test/workflow.test.ts` — `simhours stub: refuses every unverified Friday contract call with UnverifiedContractError`; [portal/run observations](../traces/operator-run-observations.json) | A SimHours endpoint and failed/deferred runs existed, but no verified live Factory/Friday delivery, successful practice, or completed graded outcome is evidenced. |
| Product 2 guarantees quality or delivery velocity. | **Unverified** | `registries/products/spec-architecture-readiness-review.json`, claim `SAR-C02` | The registry marks the claim unverified and provides no customer study or testimonial. |

## 10. Market, evaluation, and live integrations

| Claim | Status | Evidence | Limitation |
|---|---|---|---|
| A local sandbox market with 30+ prospects and six behaviors exists. | **Implemented and locally tested** | `market/prospects.json`; `src/market/replay.ts`; `test/market.test.ts`; `market/results/stage1-replay.jsonl`. | Fictional data and deterministic mock behavior only; not customer evidence. |
| A deterministic four-week replay with an owner script exists. | **Implemented and locally tested** | `market/owner-script.json`; `scripts/run_market_replay.ts`; `test/market.test.ts`; Stage 1 replay results. | Four dated priorities are scheduled and recorded, but the mock provider does not interpret their natural-language meaning. |
| Repeated `pass^k` evaluation and report comparison exist. | **Implemented and locally tested; fix comparison partial** | `src/evaluation/`; `scripts/run_evaluation.ts`; `scripts/compare_evaluations.ts`; `test/evaluation.test.ts`; `evals/results/`. | Local mock/sandbox only. A same-code comparison demonstrates the comparator, not an improvement from a code fix or real-LLM quality. |
| OpenRouter reliably completes live structured-tool work. | **Unverified** | `src/index.ts`; `src/executor/provider.ts`; `test/executor.test.ts`; [sanitized practice/graded traces](../traces/operator-run-observations.json) | Live provider calls and tool proposals were observed, but attempts included tool failures, turn-limit deferrals, and `fetch failed`; successful end-to-end work and account billing are not established. |
| Friday SimHours integration is implemented and verified. | **Unverified** | `src/integrations/simhours_adapter.ts`; `test/workflow.test.ts` — `simhours stub: refuses every unverified Friday contract call with UnverifiedContractError`; [portal/run observations](../traces/operator-run-observations.json) | The endpoint was used and live check/graded attempts are reported, but the released Friday contract is not integrated and no successful practice or completed graded result is evidenced. |

## Overall limitation

Northstar has substantial local implementation and deterministic test coverage,
but this register does not establish that it is a fully implemented or fully
completed Week 3 submission. Live provider calls and Relay/SimHours messages
occurred, but observed attempts failed or were deferred; successful external
delivery, semantic understanding of all owner-priority instructions, real-world
evaluation results, automated outcome learning, and live Friday contract
compatibility remain unverified or missing.

## Three assessment evidence categories

### Interim / Wednesday SimHours Assessment

No verified Wednesday world record, admission result, sealed-scenario evidence,
or player-agent performance evidence is available. Historical `0/3` and
`can_submit: false` information is not verified live evidence.

### Final Run / Market Week Assessment

Read-only summaries of several live graded attempts exist in
[`traces/operator-run-observations.json`](../traces/operator-run-observations.json),
but they show failures/deferred work and do not establish a completed Market
Week or prospect outcomes. Local replay and evaluation outputs are deterministic
simulations, not SimHours Market Week results.

### Final — Operator Agent Repository Assessment

This assessment is repository-based: implementation, documentation, tests,
attachments, and interview answers checked against those artifacts. Repository
test results do not prove live Market Week performance.

## Known limitations and unverified claims

- **Live Relay compatibility is unverified.** A live Relay connection and
  durable inbox/reply records were observed, but contract check failures were
  reported. Local Relay worker/client tests use synthetic sessions and do not
  prove full contract or envelope compatibility.
- **Live Factory transactions are unverified.** `submit_order` and `order_status`
  behavior is implemented for a sandbox transport and local idempotency ledger.
- **Live manual-review transactions are unverified.** Product 2's intake/status
  lifecycle is deterministic local SQLite/mock behavior.
- **Live SimHours contract compatibility is unverified.** The Friday adapter
  refuses unverified methods. The user-reported portal check had `describe`
  output-schema failures, `start_session`/`deliver`/`stop` errors, and `status`
  pass; no later live contract check is evidenced.
- **Real customer outcomes are not demonstrated.** Prospects and replay data are
  fictional.
- **Real provider billing is not demonstrated.** Measured, estimated, zero-mock,
  and unknown cost fields are separate; trace-reported cost values are not
  provider-account billing.
- **The 28-day replay is a deterministic simulation.** It does not represent real
  market traffic or real customer behavior.
- **Evaluation results are local/mock evidence.** They verify implemented behavior
  in isolated SQLite fixtures and do not establish real-LLM quality or generalization.
- **The live external contracts are incomplete.** The repository contains no
  authoritative Friday, Relay, Factory, or manual-review live contract document.
- **Some implementation gaps remain.** The runner cannot actively cancel a hanging
  scenario, calendar conflicts cover exact instants only, natural-language owner
  instructions are not fully interpreted by the mock provider, and live
  stop-within-seconds guarantees are not established.
- **Committed context and memory artifacts are limited.** Per-agent context
  recipes and assembly logic are implemented and tested, but no committed
  per-agent actual assembled-context trace is currently available.
  [`memory/README.md`](../memory/README.md) discloses why no weekly memory
  snapshot is exported; the source implements snapshot export, but no
  provenance-verified runtime snapshot is evidence here.

## Owner trust note and remaining gaps

Trust the local architecture and deterministic behavior only to the extent
shown by the source and previously recorded test results in
[`docs/RESULTS.md`](./RESULTS.md). Do not trust an `accepted` or `handled`
response as proof of a real external action: the historical practice record
contains a false `handled` response with no proposed tool call. Do not assume a
graded attempt completed; terminal run status is not recorded for the observed
attempts, and one Relay record remains indeterminate.

Still missing or unverified: official assignment PDF/Word rubric; successful
live practice and graded outcomes; complete raw and attributable live trace
bundle; current SimHours contract pass; live World/Factory/manual-review
success; live validation of the later Lead 10-turn limit; provider billing;
actual per-agent assembled-context traces;
provenance-verified memory snapshot; separate `person`/`system` scopes;
automated outcome-learning loop; full semantic owner-instruction compliance;
measured live stop latency; and runner cancellation of a hanging scenario.
