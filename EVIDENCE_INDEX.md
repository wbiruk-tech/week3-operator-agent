# Northstar Evidence Index

## Purpose

This index separates implemented functionality, local automated tests,
deterministic mock/sandbox artifacts, and live external evidence. It does not
add or reconstruct evidence.

Evidence classifications:

1. **Implemented functionality** — source and registries visibly implement it.
2. **Local automated test** — a repository test exercises it deterministically.
3. **Deterministic mock/sandbox result** — replay/evaluation/sandbox output only.
4. **Live external evidence** — official live observation or contract evidence;
   used only when present.

Redacted summaries of existing practice/graded records and a user-reported
SimHours portal check are available for OpenRouter and Relay. They show failed
or deferred work, not a successful live external action or completed Market
Week. Provider billing, Factory, manual review, Friday contract compatibility,
and Interim admission remain unverified.

## Three assessments

### Wednesday Interim: World of Agent System

MISSING: no verified world record, admission result, sealed-scenario evidence,
or player-agent performance evidence.

### Friday-Saturday Final Run: Market Week

MISSING: no live Market Week record or prospect outcome. The replay and
evaluations are deterministic local artifacts, not live evidence.

### Saturday Final: Operator Agent repository assessment

This uses repository source, registries, tests, documentation, and deterministic
artifacts. Passing tests do not prove live external or Market Week outcomes.

## Major claim evidence

| Claim or requirement | Exact supporting file | Evidence type | What it demonstrates | What it does not demonstrate | Remaining limitation |
|---|---|---|---|---|---|
| Lead plus specialists and shared executor | [workflow](./src/agents/workflow.ts), [executor](./src/executor/executor.ts), [agent registries](./registries/agents/) | Implemented functionality; local automated test | Registry resolution and local delegation/execution behavior. | Real-LLM reasoning, customer outcomes, or live provider tool execution. | MISSING live LLM/delegation evidence. |
| Registry-driven owner, product and agent extensibility | [schemas](./src/registries/schemas.ts), [loader](./src/registries/loader.ts), [registries.test](./test/registries.test.ts) | Implemented functionality; local automated test | Schema validation, cross-reference checks and temporary registry changes. | Arbitrary executable tool creation solely by data. | New source handlers are still required for new tools. |
| Per-agent context assembly and budgets | [assembler](./src/context/assembler.ts), [context docs](./docs/CONTEXT.md), [executor.test](./test/executor.test.ts) | Implemented functionality; local automated test | Per-agent source recipes, exclusions, protected entries and estimated budgets. | Actual runtime context sent to each model. | MISSING committed per-agent actual assembled-context traces. |
| SQLite scoped memory and opt-outs | [memory store](./src/memory/store.ts), [database](./src/persistence/database.ts), [persistence.test](./test/persistence.test.ts) | Implemented functionality; local automated test | `prospect`, `work`, and `business` scopes, lineage, dedupe, forgetting and opt-outs. | Person/system scopes or live memory operation. | MISSING person/system scopes and committed weekly snapshots. |
| Durable event and approval recovery | [queue](./src/events/queue.ts), [workflow](./src/agents/workflow.ts), [approval store](./src/approvals/store.ts), [dispatcher.test](./test/dispatcher.test.ts) | Implemented functionality; local automated test | Local queue claims, checkpointed approvals, restart recovery and non-rerun of finalized approvals. | Exactly-once effects at an external service. | Arbitrary interruption combinations remain unverified; live reconciliation is MISSING. |
| Calendar bookings and qualified calls | [database](./src/persistence/database.ts), [operations.test](./test/operations.test.ts) | Implemented functionality; local automated test | SQLite-backed bookings, deduplication and distinct-qualified-prospect counting. | Real prospect qualification or calls booked by customers. | Calendar checks exact instants only; live call evidence is MISSING. |
| Policy tiers, approvals and kill switch | [policy engine](./src/policy/engine.ts), [kill switch](./src/approvals/kill_switch.ts), [owner controls test](./test/owner_controls.test.ts) | Implemented functionality; local automated test | Twelve-rule local enforcement, approval decisions and persistent pause/resume. | Live stop latency or live safety across external systems. | MISSING live stop-within-seconds benchmark and live action coverage. |
| Product 1 sandbox delivery | [factory delivery](./src/integrations/factory_delivery.ts), [Product 1 registry](./registries/products/halden-trail-delivery-harness.json), [workflow.test](./test/workflow.test.ts) | Implemented functionality; local automated test; deterministic mock/sandbox result | Sandbox submit/status reconciliation and local idempotency behavior. | A real Factory contract or live order. | Live Factory evidence is MISSING; Friday contract is UNVERIFIED. |
| Product 2 local manual review | [manual review delivery](./src/integrations/manual_review_delivery.ts), [Product 2 registry](./registries/products/spec-architecture-readiness-review.json), [manual_review.test](./test/manual_review.test.ts) | Implemented functionality; local automated test | SQLite intake/status lifecycle and mismatch/consent/approval checks. | Real human review or delivery outcome. | Live manual-review evidence is MISSING. |
| OpenRouter structured tool and billing | [provider](./src/executor/provider.ts), [executor.test](./test/executor.test.ts), [sanitized run observations](./traces/operator-run-observations.json) | Implemented functionality; local automated test; observed live provider attempts | Local payload/schema parsing plus live provider traces, proposed tools, tool failures, and provider `fetch failed`. | Reliable end-to-end live work or account billing. | Provider calls were observed, but successful completion and billing are unverified. |
| Relay/World MCP operator integration | [Relay runtime](./src/integrations/relay_runtime.ts), [Relay tests](./test/relay_runtime.test.ts), [Relay worker tests](./test/relay_worker.test.ts), [sanitized run observations](./traces/operator-run-observations.json) | Implemented functionality; local automated test; observed live Relay messages | Synthetic worker tests plus existing connection/inbox/reply records and a user-reported contract check. | Full live contract compatibility or successful World action. | Replies include failures/deferred work; one record remains unattributed and indeterminate. |
| 30-prospect 28-day replay | [market replay](./src/market/replay.ts), [prospects](./market/prospects.json), [owner script](./market/owner-script.json), [replay result](./market/results/stage1-replay.jsonl), [market.test](./test/market.test.ts) | Deterministic mock/sandbox result | 30 fictional prospects, six behavior types and 28 virtual days. | Real Market Week traffic or real prospects. | Replay output is not live evidence. |
| Replay 11 qualified calls, 8 policy blocks and 12 terminal failures | [replay result](./market/results/stage1-replay.jsonl) | Deterministic mock/sandbox result | Exact aggregate values produced by the fictional replay. | Real calls, real refusals or real customer failures. | MISSING corresponding live Market Week records. |
| Repeated pass^k evaluation | [evaluation runner](./src/evaluation/runner.ts), [evaluation tests](./test/evaluation.test.ts), [Stage 6 report](./evals/results/stage6-final-validation.json) | Local automated test; deterministic mock/sandbox result | Exact pass^k for six local scenarios with k=3. | Real-LLM quality or live customer behavior. | MISSING evaluation provenance and real before/after-fix evidence. |
| Test totals | [package.json](./package.json), [test suite](./test/), [RESULTS](./docs/RESULTS.md) | Previously recorded local automated test | Latest recorded configured suite was 112/112; focused executor/Operator tests 38/38. Earlier all-compiled suite was 190/190. | Live integration or customer outcomes; current rerun for this docs update. | Counts are historical; 190 is explicitly not a current post-change total. |
| Live cost per prospect/day/agent | [cost observability](./src/observability/tracer.ts), [owner controls](./src/index.ts) | Implemented functionality | Separation of measured, estimated, unavailable and zero-mock values. | Any real provider cost or billing total. | MISSING live-provider usage/billing records. |

## Known missing artifacts

- Official assignment and grading-rubric PDF/Word artifacts: MISSING.
- Interim Wednesday world/admission/sealed-scenario evidence: MISSING.
- Successful live Friday practice or completed graded-run evidence: MISSING.
- Redacted failure/deferred run summaries: available at `traces/operator-run-observations.json`; full raw and complete runtime trace bundle: MISSING.
- Actual per-agent assembled-context dumps: MISSING.
- Provenance-verified committed weekly memory snapshots: MISSING; see `memory/README.md`.
- Evaluation provenance directory: MISSING.
- Real before/after-fix evaluation pairs: MISSING.
- Live provider usage/billing: MISSING.
- Complete raw live Relay inbox/ACK/reply evidence: MISSING; sanitized failure/deferred summaries are present, but full envelope compatibility is unresolved.
- Live Factory submit/status/delivery evidence: MISSING.
- Live manual-review submission/status evidence: MISSING.
- Live real-customer messages or prospects: MISSING.
- Separate person and system memory scopes: MISSING.

## Grading-row evidence boundary

| Repository grading row | Evidence-supported estimate | Missing evidence |
|---|---|---|
| Architecture | 5: strong implementation and local tests. | No live integration is required to see design, but live readiness remains missing. |
| Context architecture | 3: recipes and tests are strong. | Actual per-agent runtime context traces are MISSING. |
| Memory and persistence | 3: SQLite and restart behavior are strong. | Weekly snapshots and person/system scopes are MISSING. |
| Validation and tests | 3: substantial deterministic local evidence. | Live results and real provenance/before-after evidence are MISSING. |
| Control and truth | 5: strong local policy, approval and kill-switch evidence. | Live stop latency and external action reconciliation are MISSING. |
| Cost and claims | 3: claims are honestly bounded and implementation exists. | Live provider cost and real outcome records are MISSING. |

These are evidence estimates, not guaranteed grades. A missing artifact or
undisclosed gap can change the grading result.
