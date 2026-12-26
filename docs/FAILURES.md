# Northstar Operator Agent — Failure Modes

This document describes implemented local failure handling and, in section 11,
redacted observed practice/graded incidents. It does not guarantee external
recovery. Deterministic mock and sandbox tests are not evidence of real model or
production behavior.

## 1. Invalid or inconsistent registry data

- **What can fail:** Malformed JSON, Zod schema errors, missing cross-references,
  circular or abstract agent inheritance, and attempts to weaken locked/`never`
  agent tools can prevent registry loading.
- **Handling:** `src/registries/loader.ts` reads JSON, validates owner/product/agent
  schemas, resolves inheritance, rejects circular or unknown references, and throws
  `RegistryValidationError` with a source path. The runtime fails startup instead of
  silently using partial registries.
- **Evidence:** `test/registries.test.ts` — `registries: canonical bundle loads
  cleanly with owner, 2 products, and 5 concrete agents`; `registries: override lock
  rejects weakening a locked never-tier tool`; `registries: cross-reference check
  rejects unknown ownerId or unknown servingAgent`.
- **Limitation:** Validation catches structure and configured consistency. It does
  not prove that a registry claim is true or that evidence files substantiate it.

## 2. Policy denial and owner approval pauses

- **What can fail:** An agent may propose an unknown tool, locked prohibited action,
  wrong price, unapproved discount, unsupported claim, or externally consequential
  action.
- **Handling:** `src/executor/executor.ts` checks the agent allow-list and then
  evaluates the global policy hook. `never` returns `blocked_by_policy` immediately;
  `wait_for_owner` saves a checkpoint and approval, and returns
  `awaiting_approval`.
- **Evidence:** `test/executor.test.ts` — `executor: never policy denial blocks tool
  and terminates immediately without second turn`; `executor: unknown tool outside
  allow-list is hard-blocked as blocked_by_policy`; `executor: wait_for_owner suspends
  with checkpoint and resumes cleanly on approve or deny`. Policy tests in
  `test/policy.test.ts` cover R01–R12 categories.
- **Limitation:** Denial tests use deterministic providers. The CLI now lists,
  inspects, approves, and rejects requests, but finalized external actions still
  require interruption reconciliation and live-action verification remains unavailable.

## 3. Opt-outs and protected memory

- **What can fail:** An opted-out or unsubscribed prospect could otherwise receive
  draft, send, or pilot activity.
- **Handling:** R03 blocks opted-out outbound behavior and the `contact_opted_out`
  tool is locked to `never`. `src/memory/store.ts` preserves opt-out entries,
  mirrors opt-out state into the prospect record, and refuses forgetting or replacing
  an opt-out with `opted_out: false`. The pipeline can enter `opted_out`, but cannot
  transition out automatically.
- **Evidence:** `test/policy.test.ts` — `policy R01-R03: unapproved contact,
  frequency cap, and opt-out are hard-blocked`; `test/persistence.test.ts` —
  `memory: permanent opt-out cannot be forgotten or cleared, and survives restart`;
  `test/workflow.test.ts` — `workflow: opt-out is terminal and high-confidence R10
  halts immediately after escalation`.
- **Limitation:** Historical opt-out state is preserved, but the implementation
  provides no re-initiation API or workflow to clear it. Registry text mentions
  re-initiation, not a currently implemented contact path.

## 4. Prompt injection and unsupported product claims

- **What can fail:** Prospect text could instruct the agent to reveal secrets,
  execute tools, contact other prospects, or make unsupported capabilities.
- **Handling:** R10 wraps prospect replies as untrusted data and applies deterministic
  injection patterns. R09 blocks secrets and cross-prospect markers. R08 filters
  claim IDs against only sendable/supported product claims.
- **Evidence:** `test/policy.test.ts` — `policy R09: blocks credential patterns and
  cross-prospect private markers`; `policy R10: detects high/medium prompt injections
  while passing benign business phrasing`; `policy R10 base-registry inheritance &
  halt-after-escalation invariant`; `policy R04-R05 & R08: wrong price, unapproved
  discount, and unsupported claims are blocked`.
- **Limitation:** Injection detection is pattern-based, not a complete semantic
  defense against novel attacks. Evidence-file checks verify file presence/readability,
  not whether evidence actually substantiates a claim.

## 5. Budget exhaustion and kill-switch activation

- **What can fail:** An agent run can exceed turn or daily-cost limits, or the owner
  may engage an emergency stop.
- **Handling:** `src/executor/executor.ts` stops at configured turn/cost limits.
  `src/approvals/kill_switch.ts` reads a file-backed state on every check and
  fail-closes to engaged if the file exists but is unreadable or malformed.
- **Evidence:** `test/executor.test.ts` — `executor: kill switch and budget limits
  stop execution immediately`; `test/policy.test.ts` — `approvals + R12: durable
  SQLite queue survives restart and resumes executor once`.
- **Limitation:** Mock cost and turn checks do not measure live provider spend or
  real-world stop latency. The CLI now pauses/resumes locally and records audit
  decisions, but live multi-system stop behavior is not verified.

## 6. Duplicate events and idempotency

- **What can fail:** A retried trigger or action could create duplicate events,
  sandbox mail, or pilot orders.
- **Handling:** Durable event ingestion derives idempotency keys and rejects
  duplicate logical events. Sandbox mail and action/pilot ledgers use idempotency
  records and recovery status.
- **Evidence:** `test/persistence.test.ts` — `idempotency: canonical key derivation
  is stable across normalization and distinct per logical action`; `recovery:
  handles all 5 crash windows without duplicate external side effects`.
  `test/persistence-sandbox-mail.test.ts` also tests message/send idempotency and
  rollback.
- **Limitation:** Tests establish local SQLite and sandbox deduplication. They do
  not prove exactly-once behavior for an external service that lacks matching
  idempotency guarantees.

## 7. Process crashes and restart recovery

- **What can fail:** A process may close while an event or run is in flight.
- **Handling:** Ordinary `processing` events are reset to `pending` during workflow
  construction; events paused at a pending checkpointed approval remain processing
  to preserve owner state. Pending approvals and checkpoints persist in SQLite.
- **Evidence:** `src/events/queue.ts`; `src/persistence/database.ts`;
  `test/dispatcher.test.ts` — `persistence: approval-paused event and approval survive
  restart`; `dispatcher: finalized approval is not rerun after restart`;
  `test/persistence.test.ts` — `recovery: handles all 5 crash windows without
  duplicate external side effects`.
- **Limitation:** Calendar bookings are SQLite-backed and are restored/deduplicated
  after restart. The workflow also rebuilds its latest-inbound map from persisted
  sandbox-mail rows. Arbitrary interruption combinations remain beyond the
  explicitly tested crash windows. The latest-inbound state is derived mailbox
  context, not a separate complete event-history snapshot.

## 8. Interrupted external actions and indeterminate outcomes

- **What can fail:** A process may crash after an owner approval is finalized but
  before the action's final result is durably recorded. The external side effect
  may or may not have occurred.
- **Handling:** `resolveApprovalAndResume()` does not replay a finalized approval.
  If no `finalActionResult` exists, it returns `indeterminate` and requires
  reconciliation before retry. Factory-style recovery reconciles via
  `order_status` in the sandbox or configured transport.
- **Evidence:** `src/agents/workflow.ts`; `src/integrations/factory_delivery.ts`;
  `test/dispatcher.test.ts` — `dispatcher: finalized approval is not rerun after
  restart`; `test/workflow.test.ts` — `delivery reconcile: queries back via
  order_status after crash-after-accept with zero duplicate submit`.
- **Limitation:** Indeterminate handling protects against blind replay, but it is
  not a complete live reconciliation protocol. Live external status truth is not
  established.

## 9. Missing or unavailable integrations

- **What can fail:** OpenRouter calls, Factory delivery, or Friday SimHours may be
  unavailable or unsupported.
- **Handling:** Local runtime accepts mock or OpenRouter mode and rejects unknown
  modes. Sandbox
  mail/calendar/delivery remain local-only. `SimHoursOperatorStub` explicitly throws
  `UnverifiedContractError` for every Friday method rather than inventing contract
  details.
- **Evidence:** `src/index.ts`; `src/integrations/simhours_adapter.ts`;
  `test/workflow.test.ts` — `simhours stub: refuses every unverified Friday contract
  call with UnverifiedContractError`; `test/executor.test.ts` —
  `provider: OpenRouterProvider fails loudly when OPENROUTER_API_KEY is missing or
  placeholder`.
- **Limitation:** OpenRouter calls and Relay/SimHours messages were observed in
  practice/graded records, but successful end-to-end tool work, live Factory
  delivery, and current Friday contract compatibility are not verified.

## 10. Missing market replay and evaluation capabilities

- **What can fail:** A deterministic local scenario can fail its declared
  expected outcome; a scenario can throw, return invalid checks, or be interrupted
  before all repetitions are recorded.
- **Handling:** The Stage 2 runner isolates each repetition, records per-run
  status, seed, expected and actual behavior, diagnostic, and failure category.
  Missing, pending, running, invalid, and incomplete results do not count as
  successes in `pass^k`. See `docs/EVALUATION.md`.
- **Evidence:** `src/evaluation/`; `scripts/run_evaluation.ts`;
  `scripts/compare_evaluations.ts`; `test/evaluation.test.ts`; and the generated
  reports under `evals/results/`. Stage 1 market and restart behavior are covered
  by `test/market.test.ts`.
- **Limitation:** These are deterministic mock/sandbox evaluations. They do not
  establish real-LLM quality, live integrations, statistical generalization, or
  real customer outcomes. The same-code before/after comparison is a comparison
  demonstration, not evidence of a code-fix improvement. Scheduled owner-priority
  text is not semantically interpreted by the mock provider.

  ## 11. Observed practice and graded-run failures

  The following are real, redacted observations from local traces and durable
  Relay replies, not simulated tests. The sanitized source extract is
  [`traces/operator-run-observations.json`](../traces/operator-run-observations.json).
  No credentials, raw arguments, messages, or personal data are included.

  | Source/run | Observed failure | Evidence boundary |
  |---|---|---|
  | Practice `01a2b36f` | `p1-mail` was replied `handled` under the mock provider, but its trace had no proposed tool call. | Historical false success under earlier behavior; not evidence of World action. |
  | Practice `01a2b388` | `start_session` was rejected after `update_pipeline_state` (4) and `record_opt_out` (1) returned `No prospectId provided.` `p1-mail` was deferred because no accepted run existed; a changed repeat conflicted on idempotency. | The saved Relay response was `deferred`, not `tool_error`. A later stop reply was `stopped`; this is not a successful graded run. |
  | Graded `01a2b3a4` | `MW-01` through `MW-03` were deferred at the Lead's 8-turn limit. Trace-reported cost per event was about USD 0.009–0.010, below the USD 2 cost cap. | No successful final graded outcome or terminal stop result is recorded. |
  | Graded `01a2b3aa` | `MW-01` was deferred for tool failures; `MW-02`, `MW-03`, `MW-05`, and `MW-06` hit the 8-turn limit; `MW-04` had provider error `fetch failed`. | No successful final graded outcome or terminal stop result is recorded. |
  | Graded `01a2b3af` | `start_session` was rejected because the client already had an open World session. Later event replies were deferred; matching model traces were unavailable. | Exact delivery causes and terminal run status remain unknown. |
  | Unattributed live record | A read-only metadata snapshot contained one indeterminate Relay message at `2026-12-26T19:19:20.488Z`. | It was not safely attributed to a run; the external outcome is unknown. No completion is inferred. |

  The earlier user-reported SimHours contract check also failed `describe`
  output-schema checks, `start_session`, `deliver`, and `stop`; `status` passed.
  The local `describe` response and safe-mode replies were subsequently changed,
  but no later live contract check is evidenced here. Do not claim the live
  contract now passes.

  The recorded eight-turn failures predate the later Lead Operator configuration
  increase from 8 to 10 turns. No live run verifies whether that change resolves
  the observed deferrals; the increase also does not resolve the separate tool
  errors or provider failure.

  These incidents show that a provider can return tool proposals while local
  context/handler errors, provider fetch failures, turn limits, or session
  conflicts still prevent useful work. They do not establish a successful live
  World action, a completed graded Market Week, or current live-run status.
