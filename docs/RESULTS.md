# Northstar Operator Agent — Implementation and Evaluation Results

## Three Week 3 assessment evidence categories

### Interim / Wednesday SimHours Assessment

No verified Wednesday world record, admission result, sealed-scenario evidence,
or player-agent performance evidence is available in this repository. Historical
reported `0/3` and `can_submit: false` information is not verified live evidence.

### Final Run / Market Week Assessment

Redacted summaries of several live graded attempts exist in
[`traces/operator-run-observations.json`](../traces/operator-run-observations.json),
but they show failed/deferred work and do not establish a completed Market Week
or prospect outcomes. The 28-day replay and repeated evaluation are deterministic
local simulations, not SimHours Market Week results.

### Final — Operator Agent Repository Assessment

This evidence is repository-level: source code, registry data, documentation,
tests, replay/evaluation reports, attachments, and interview answers checked
against the repository. Repository validation does not prove live Market Week
performance or live SimHours outcomes.

## Repository validation evidence

The following commands and reports support the repository assessment only.

## Previously recorded verification evidence

This is the latest validation evidence recorded during the implementation
session, not a rerun for the current documentation-only update. No build,
typecheck, tests, service, or database writes were run for this update.

| Command / suite | Recorded result |
|---|---:|
| `npm.cmd run typecheck` | Passed |
| `npm.cmd run build` | Passed |
| `npm.cmd test` | 112 passed, 0 failed |
| Focused executor + Operator tests | 38 passed, 0 failed |
| `node --test dist/test/*.test.js` | 190 passed, 0 failed in an earlier validation; not a current post-change count |
| Evaluation tests | 12 passed, 0 failed |
| Market/replay tests | 6 passed, 0 failed |
| Operations tests | 7 passed, 0 failed |
| Owner-control tests | 5 passed, 0 failed |
| Manual-review tests | 3 passed, 0 failed |
| Operator contract tests | 17 passed, 0 failed |

The focused and category-specific counts are individual historical commands,
not disjoint partitions that should be summed. The all-compiled count predates
later test changes. These are local implementation results; replay and
evaluation JSON are deterministic artifacts, not live market outcomes.

## Stage 2 Repeated Evaluation

Two independent evaluations were run with:

`npm.cmd run evaluate -- --k 2 --seed northstar-stage2-final-v2 --output <name>.json`

Each report contains six selected scenarios and 12 individual trials; each had
12/12 passing runs and `pass^2 = 6/6` scenarios. Their per-run records were
byte-identical after serializing the stable fields (`scenarioId`, `runNumber`,
`seed`, `status`, `checks`, and `failures`). Evaluation IDs and run timestamps
were excluded from that comparison.

The final reports are `evals/results/stage2-verified-a.json` and
`evals/results/stage2-verified-b.json`. Their comparison was generated using:

`npm.cmd run evaluate:compare -- --before evals/results/stage2-verified-a.json --after evals/results/stage2-verified-b.json --output stage2-verified-comparison.json`

The comparison was compatible, with zero pass^2 delta, no scenario changes,
no new or resolved failures, and no inferred improvement. This is deterministic
mock evidence, not evidence of improved real-model or customer outcomes.

A fresh Stage 6 audit run also produced
`evals/results/stage6-final-validation.json` with `k = 3`, 18 recorded pass
runs, and `pass^k = 6/6`. It included the same six local scenarios and no failed,
incomplete, invalid, pending, running, or missing runs.

## Deterministic Replay Results

The default generated replay in `market/results/stage1-replay.jsonl` reports:

- 11 qualified calls.
- 8 policy blocks.
- 12 terminal failed events.
- 25 outbound and 25 inbound synthetic records.

These are deterministic mock/sandbox replay totals for 30 fictional prospects.
They are **not** real customer outcomes, real messages sent, real approvals,
real calls booked, or evidence of a live SimHours Market Week. The actual
submission must retain the separate assessment boundary stated above.

## Implemented Local Capabilities

- **Agent delegation:** Lead and specialist registry records exist in
  `registries/agents/`; `src/agents/workflow.ts` resolves and runs specialists.
  `test/e2e_delegation.test.ts` contains `workflow: lead operator delegates to
  research specialist E2E` and `workflow: lead delegates to a specialist added
  through registry JSON`.
- **Registry validation:** `src/registries/loader.ts` and
  `src/registries/schemas.ts` validate JSON and cross-references.
  `test/registries.test.ts` includes canonical bundle loading, Product 2
  extensibility, inheritance safety, and evidence-reference checks.
- **Policy and approvals:** `src/policy/engine.ts`, `src/executor/executor.ts`, and
  `src/approvals/store.ts` implement the four tiers and durable approval checkpoints.
  Relevant tests include `test/policy.test.ts` policy R01–R12 and approval tests,
  plus `test/executor.test.ts` — `executor: wait_for_owner suspends with checkpoint
  and resumes cleanly on approve or deny`.
- **Persistence and recovery:** `src/persistence/database.ts`,
  `src/events/queue.ts`, and `src/agents/workflow.ts` implement SQLite state,
  event claims, crash recovery, and approval preservation.
  `test/dispatcher.test.ts` and `test/persistence.test.ts` contain the named
  lifecycle, approval-restart, shutdown, and crash-recovery tests.
- **Memory:** `src/memory/store.ts` implements prospect/work/business scopes,
  deduplication, lineage, forget handling, and protected opt-outs.
  `test/persistence.test.ts` contains `memory: permanent opt-out cannot be forgotten
  or cleared, and survives restart` and `memory: deduplication, supersede lineage,
  forget non-protected, scoped access, and weekly snapshot`.
- **Observability:** `src/observability/tracer.ts` provides traces and
  measured/estimated/zero-mock cost summaries.
  `test/executor.test.ts` contains `observability: JsonlTraceWriter redacts secrets
  and summarizeTraces separates cost sources`.
- **Context evidence boundary:** `src/context/assembler.ts` implements per-agent
  recipes, source isolation, protected sources, estimated budgets, and compaction.
  `test/executor.test.ts` contains direct context-assembly assertions, but there is
  no committed per-agent actual assembled-context trace artifact.
- **Memory snapshot boundary:** `src/memory/store.ts` implements
  `exportWeeklySnapshot()` and test coverage verifies the generated snapshot shape.
  `memory/weekly/` contains no committed weekly snapshot file, so no runtime-
  generated snapshot is reported as existing evidence.
- **Goal tracking:** `src/pipeline/state_machine.ts` calculates owner goal progress.
  `test/workflow.test.ts` contains the named `goal progress:` tests.

## Deterministic Delegation Comparisons

`test/e2e_delegation.test.ts` contains two focused controlled comparisons:

1. **`deterministic eval: delegation enables a specialist-only operation, not a
   real-LLM quality comparison`** compares a Lead-only attempt with a Lead-to-
   Research path for a specialist-only prospect-memory operation. The test verifies
   isolated initial context, capability availability, persisted specialist memory,
   result return to Lead, and measured deterministic model/delegation/tool counts.
2. **`deterministic eval: simple task gains no correctness from delegation, not a
   real-LLM quality comparison`** compares direct Lead execution with unnecessary
   delegation for the registered product status. Both arms use the same expected
   answer and isolated fixtures.

These tests establish deterministic workflow, capability, context, persistence, and
delegation behavior. They use `MockModelProvider` responses and do not establish
real-LLM reasoning quality, customer outcomes, or which approach would perform better
with a live model.

## Evaluation Scope and Limitations

Stage 1 provides a deterministic local 30-prospect, 28-day replay. Stage 2 adds
six deterministic evaluation scenarios, repeated execution, per-run records,
failure classification, reproduction, and report comparison. The dated
owner-priority instructions are scheduled and recorded, but the mock provider
does not understand their natural-language meaning; full semantic compliance
with every owner instruction is not verified.

These evaluation runs do not establish real-LLM quality, statistical
generalization, production reliability, live integration behavior, or real
customer outcomes. There is no automated campaign-outcome learning loop.

## Integration Status

- **OpenRouter:** the runtime accepts `OPERATOR_MODE=openrouter`; practice and
  graded records show actual provider traces, proposed tools, tool failures,
  and a `fetch failed` provider error. Those attempts did not establish reliable
  end-to-end event handling or account billing. Stage 1–Stage 6 evaluations use
  mock providers and do not make provider requests.
- **Factory delivery:** `src/integrations/factory_delivery.ts` and the sandbox
  transport provide local, idempotent recovery behavior.
  `test/workflow.test.ts` contains `delivery reconcile: queries back via
  order_status after crash-after-accept with zero duplicate submit`, but it is a
  sandbox test. Live Factory endpoint delivery remains unverified.
- **Friday SimHours:** `src/integrations/simhours_adapter.ts` is an explicit
  unverified stub. `test/workflow.test.ts` contains `simhours stub: refuses every
  unverified Friday contract call with UnverifiedContractError`. The actual released
  Friday contract has not been integrated or checked.
- **Relay and manual review:** local Relay persistence/worker tests and the local
  manual-review intake tests pass. Live Relay compatibility, live manual-review
  submission/status, and current SimHours health/contract compatibility remain
  unresolved. The last supplied portal result had `describe` output-schema
  failures and start/deliver/stop tool errors; no later live contract check is
  evidenced. The latest local Operator `describe` response is tested, but this
  is not evidence that the live health service accepts the complete MCP envelope.

## Observed practice and graded-run evidence

Read-only local records show actual practice and graded attempts with the
OpenRouter provider. Practice run `01a2b36f` returned `handled` for `p1-mail`
with no proposed tool call under the then-current mock behavior. Practice run
`01a2b388` was rejected at start after five `No prospectId provided.` tool
errors; its later delivery reply was `deferred`. Graded run `01a2b3a4` hit the
eight-turn Lead limit for three deliveries, despite trace-reported cost far
below the configured cost cap. Graded run `01a2b3aa` additionally recorded
tool failures and a provider `fetch failed`. Graded run `01a2b3af` was rejected
at start because a World session was already open; delivery traces were not
available. A separate Relay record remains unattributed and indeterminate.

The recorded eight-turn events predate the later Lead Operator configuration
increase from 8 to 10 turns. No live record validates the updated limit.

See the redacted [practice and graded-run extract](../traces/operator-run-observations.json)
and [replay policy examples](../traces/stage1-replay-policy-examples.json).
The reviewed records do not establish a successful live World action, a
completed graded run, or the current state of any run. The portal contract
check reported `describe` output-schema failures, `start_session`, `deliver`,
and `stop` errors, with `status` passing; local fixes were made, but no later
live contract check is evidenced.

## Overall Status

Northstar has local registry, executor, policy, approval, persistence, recovery,
memory, replay, and repeated-evaluation implementations. The listed local
validation commands passed, but this does not establish full assignment
completion or live integration success.

Remaining limitations include real-world LLM/customer evidence, full natural-
language owner-instruction compliance, live Factory/Relay verification, and the
unverified Friday SimHours contract. The Stage 2 runner does not enforce an
active per-scenario timeout; interrupted `pending`/`running` slots are counted
as incomplete. No external services were contacted for the Stage 2 validation
reported here.
