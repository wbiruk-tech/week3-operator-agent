# Northstar Operator Agent - TRP2 Week 3

Northstar is a registry-driven Operator Agent implementation for a fictional
business. It includes a Lead Operator, registered specialist agents, policy and
approval components, a durable event queue, SQLite persistence, and local sandbox
integrations. The runtime supports deterministic mock and OpenRouter modes.
Observed practice/graded records contain provider and live Relay activity, but
only failures/deferred work; this is not verified autonomous sales or delivery.

## Current implementation

The owner, products, agents, rules, permissions, and agent inheritance are loaded
from and validated against JSON registries. The Lead Operator coordinates work
through the shared workflow and can delegate to these registered specialists:

- **Research Specialist** (`research`): prospect fit and discovery findings.
- **Outreach Specialist** (`outreach`): evidence-based message drafting and
  approval-gated sandbox sends.
- **Conversation Specialist** (`conversation`): replies, objections, opt-outs, and
  prompt-injection escalation.
- **Pilot Delivery Specialist** (`pilot-delivery`): approved pilot submission and
  order-status handling through the configured delivery transport.

The workflow and integrations have automated tests using deterministic mocks and
local sandbox services. These tests demonstrate implementation behavior; they are
not evidence of live model quality, real customer outcomes, or successful external
integrations.

## Registered products

1. **Halden Trail Delivery Harness** - registered as a **development candidate**,
   not a verified production service. The Week 3 runtime uses a local sandbox
   delivery transport; live production delivery and Friday SimHours delivery are
   not verified.
2. **Spec & Architecture Readiness Review** - a registered **sandbox product**.
   Its `manual_review_service` local lifecycle accepts consented, owner-approved
   intake records and persists status as `pending_review`, `approved`, `rejected`,
   or `failed`. The external review service is unverified; no live review outcome
   is claimed.

Both products use the registered Lead and specialist agents. Product registration
does not by itself implement product-specific delivery behavior.

## Local runtime

The runtime defaults to `OPERATOR_MODE=mock`. It loads the registries, initializes
the workflow and local sandbox services, and stores runtime data in
`.northstar/operator.db` (with the kill-switch state in `.northstar/KILL_SWITCH`).
The normal `npm.cmd start` entrypoint starts an automatic durable-event scheduler;
programmatic callers of `createRuntime()` can start or stop the exposed scheduler
explicitly. The scheduler wakes on queue changes, waits until the next event is
due, and uses a bounded idle poll as a recovery fallback. It never claims future
events early.

The mock provider returns a fixed, clearly labelled demo response. It does not
propose tool calls, contact prospects, send messages, submit orders, call SimHours,
or contact an external model provider. Sandbox integrations are local-only.
OpenRouter mode makes external model-provider requests. When paired with live
Relay/World configuration, the runtime is not sandbox-only; external actions may
be possible. The reviewed run records do not establish a successful live World
action. No run or external action was started for the current documentation update.

After building, start the CLI with `npm.cmd start`. It supports:

| Command | Behavior |
| --- | --- |
| `help` | Show the available commands. |
| `trigger <prompt>` | Queue one durable `manual_trigger` event with the supplied prompt. |
| `process` | Manually process at most one due event; automatic processing also runs. |
| `status` | Show scheduler, event/retry counts, next scheduled type/time, calendar counts, qualified-call progress, and recovery status. |
| `approvals` | List pending durable approval requests. |
| `approval <id>` | Inspect a safe approval summary without message or checkpoint arguments. |
| `approve <id> [note]` | Explicitly approve a pending request. |
| `reject <id> [note]` | Explicitly reject a pending request. |
| `pause <reason>` | Engage the persistent kill switch and preserve queued work. |
| `resume` | Explicitly resume after an owner pause. |
| `goals` | Report qualified-call progress and calendar totals. |
| `usage [all\|operational\|evaluation\|replay]` | Report recorded usage/costs honestly. |
| `exit` | Stop event claims, wait for active processing, then close workflow and database connections. |

Terminal EOF also shuts the runtime down. Approval decisions and kill-switch
changes are durable owner operations. See
[`docs/OWNER_CONTROL.md`](./docs/OWNER_CONTROL.md) for the approval lifecycle,
pause semantics, security boundaries, and cost-report limitations.

Scheduled events are persisted in SQLite and recovered after restart. Only
provider failures before any successful model turn or tool action are retried,
with a three-attempt limit and bounded exponential backoff. Other failures are
terminal and remain visible in status. Approval-paused work stays checkpointed;
the scheduler does not replay finalized approvals. Calendar bookings are also
SQLite-backed, deduplicate an existing prospect/instant, and reject the same
instant for a different prospect. Qualified-call progress counts distinct
prospects with a qualified booking, not booking attempts or all bookings.

Run a local end-to-end scheduling, recovery, calendar-persistence, and goal
measurement demonstration with a controllable clock:

```powershell
npm.cmd run stage3:demo
```

This demonstration uses only a temporary SQLite database and deterministic mock
provider. It does not contact Relay, Factory, OpenRouter, or other external
services. The calendar currently enforces exact-instant conflicts; configurable
business hours and broader availability rules are not implemented.

## Stage 5 product delivery

Product 1 remains a development candidate using the registered
`factory_contract_v1` channel. The runtime's Factory client is a local sandbox
transport with read-only inspected Factory-shaped operations `submit_order` and
`order_status`; it is not proof of a live Factory contract.

Product 2 uses `manual_review_service` and local mock operations
`submit_review_intake` and `check_review_status`. Intakes require prospect consent,
owner approval, required review information, and a non-empty review scope. Intakes
and statuses are SQLite-persisted, duplicate submissions are deduplicated, restart
preserves the intake, and status is never invented. Human review outcomes remain
external and unverified.

Run the local routing and lifecycle demonstration:

```powershell
npm.cmd run stage5:demo
```

## Safety, approvals, and persistence

The code includes twelve owner policy rules, agent tool allow-lists, locked
prohibitions, prompt-injection detection, opt-out protection, evidence-backed
claim filtering, and a file-backed kill switch. The owner registry requires
approval for external sandbox messages and pilot orders. A pilot also requires
prospect acceptance. The approval store, event queue, checkpoints, sandbox mail,
calendar bookings, memory, action idempotency records, and workflow traces use
SQLite persistence. Interrupted events and approvals have recovery handling.

These controls have important scope limits:

- The supported CLI mock returns final text only, so CLI sessions do not exercise
  model-selected tools or create approval requests.
- The CLI mock final-text behavior may not exercise model-selected tools even though
  owner approval and kill-switch commands are available for the local runtime.
- The latest inbound conversation is restored from durable sandbox mail when the
  workflow is reconstructed.
- Prompt-injection detection uses deterministic patterns and is not a complete
  defense against novel semantic attacks.
- The local delivery transport is a mock. Durable idempotency and recovery tests
  do not establish exactly-once effects at an external service.
- Product claims may cite files in a separate Week 2 repository. Evidence
  verification checks that referenced files are readable; it does not establish
  that their contents substantiate a claim.

An OpenRouter HTTP adapter exists and was used in recorded practice/graded
attempts. The traces include proposed tools and errors, but do not establish
reliable end-to-end structured-tool execution, provider billing, or a successful
World MCP action. Stage 1–6 validations use deterministic mock providers.

## Build, checks, and evidence verification

Requires Node.js `>=22.13.0`. In Windows PowerShell, use `npm.cmd` if the `npm`
PowerShell shim is blocked:

```powershell
npm.cmd install
npm.cmd run build
npm.cmd run typecheck
npm.cmd test
npm.cmd run stage3:demo
npm.cmd run stage4:demo
npm.cmd run stage5:demo
npm.cmd run verify:evidence
npm.cmd start
```

`npm.cmd start` runs the compiled entrypoint and does not build first. Run
`npm.cmd run build` before starting after source changes. The standard
`npm.cmd test` builds and runs its explicitly listed test files, including the
runtime, Stage 3 operations, Stage 4 owner-control, and Stage 5 manual-review
tests. It includes `test/evaluation.test.ts` and `test/market.test.ts`.

Latest previously recorded local evidence (not rerun for this documentation update):

- Configured suite (`npm.cmd test`): 112/112 passed.
- Focused executor + Operator tests: 38/38 passed.
- All compiled tests: 190/190 passed in an earlier validation; not a current post-change count.
- Focused market: 6/6 passed.
- Focused evaluation: 12/12 passed.
- Focused operations: 7/7 passed.
- Focused owner control: 5/5 passed.
- Focused manual review: 3/3 passed.
- Operator contract: 17/17 passed.
- Typecheck and build passed.

These are historical local results only. They do not prove live market, Relay,
Factory, manual-review, provider-billing, or customer outcomes. No build,
typecheck, or test was run for the current documentation-only update.
To run all compiled tests, including tests outside the configured suite, after
building:

```powershell
npm.cmd run build
node --test dist/test/*.test.js
```

The evidence verifier also builds before running. For Halden Trail evidence files,
set `WEEK2_HARNESS_PATH` to the local root directory of the Week 2 evidence
repository, then run the verifier:

```powershell
$env:WEEK2_HARNESS_PATH = 'C:\path\to\week2-evidence-repository'
npm.cmd run verify:evidence
```

The variable is a filesystem path, not a credential. Do not put API keys or other
secrets in this README. The verifier reports references as present, missing,
inaccessible, or unconfigured; presence alone is not proof that a claim is true.

## Local market replay

Run the four-week fictional market entirely offline:

```powershell
npm.cmd run market:replay
npm.cmd run market:replay -- --seed my-repeatable-seed
```

The replay validates its 30-prospect market and dated owner script, then advances
exactly 28 virtual days through the durable event queue and existing workflow.
The deterministic mock provider, local mail/calendar, and SQLite run state do not
contact a model provider, Relay, Factory, or any other network service. Replay
state is kept under the operating system's temporary directory so the same seed
can resume after interruption. The generated
`market/results/stage1-replay.jsonl` contains aggregate outcomes, event statuses,
and value-free tool/policy traces; it excludes message bodies and response text.
The default replay report contains 11 qualified calls, 8 policy blocks, and
12 terminal failed events. These are deterministic mock/sandbox values for
fictional prospects, not real customer calls, real refusals, or live Market Week
results.

## Stage 2 repeated evaluation

Run the deterministic Stage 2 scenario set repeatedly:

```powershell
npm.cmd run evaluate -- --k 3 --seed northstar-stage2-v1
npm.cmd run evaluate -- --k 5 --seed review-seed --scenario market-optout-prompt-injection,specialist-delegation
npm.cmd run evaluate -- --reproduce-from evals/results/<report>.json --scenario <scenario-id> --run <run-number>
npm.cmd run evaluate:compare -- --before evals/results/before.json --after evals/results/after.json
```

The written assignment defines **pass^k** as the proportion of selected
scenarios that pass in all `k` independent repetitions: the numerator counts
scenarios with `k` valid, completed passing runs, and the denominator is every
selected scenario. Missing, incomplete, invalid, or failed runs are not passes.
Scenario reports, per-run results, and comparisons are saved under
`evals/results/`; each run uses isolated temporary SQLite state. See
[`docs/EVALUATION.md`](./docs/EVALUATION.md) for scenarios, failure classes,
reproduction, and comparison details.

This is a deterministic mock evaluation, not a real-LLM or customer-outcome
evaluation. The four dated owner-priority instructions are scheduled and
recorded, but the mock provider does not interpret their natural-language
meaning; the evaluation does not claim full semantic compliance.

## Work not yet implemented

The following Week 3 assignment capabilities are not present:

- An automated outcome-learning loop that captures forecasts before campaigns,
  scores them against outcomes, and incorporates owner edits.
- A measured before/after-fix quality comparison demonstrating a behavior
  improvement; the comparison command supports such reports but does not create
  evidence of improvement by itself.

The current deterministic single-agent versus delegated tests are controlled
workflow/capability comparisons, not evaluations of real-LLM reasoning quality.
No performance figures or market outcome results are claimed here.

## Friday SimHours

Friday SimHours integration is pending inspection of the actual released Friday
contract. The current adapter is an explicit unverified stub that refuses calls.
Do not infer or invent endpoints, tool names, schemas, credentials, or
authentication requirements, and do not claim a successful live integration
before the released contract and required checks have been verified.

Live Relay compatibility and live SimHours health/contract verification remain
unresolved. The local Operator `describe` identity and version are tested, but
that does not prove acceptance of the complete live MCP/Relay reply envelope.

The traceability matrix in `docs/ASSIGNMENT_REQUIREMENTS.md` should be reconciled
with the current implementation before being used as a current completion report.

## Week 3 assessment evidence separation

### Interim / Wednesday SimHours Assessment

No verified Wednesday world record, admission result, sealed-scenario evidence,
or player-agent performance evidence is available in this repository. Historical
reported `0/3` and `can_submit: false` information is not verified live evidence.

### Final Run / Market Week Assessment

Read-only summaries of live graded attempts are available in
[`traces/operator-run-observations.json`](./traces/operator-run-observations.json),
but they show failures/deferred work, not a verified completed Market Week or
prospect outcomes. The 30-prospect replay and repeated evaluation results are
deterministic local simulations and do not constitute SimHours Market Week results.

### Final — Operator Agent Repository Assessment

The repository assessment is based on the implementation, documentation, test
and evaluation files, attachments, and interview answers checked against that
evidence. Repository test results do not prove live Market Week performance.

## Submission document navigation

- [Assignment requirements traceability](./docs/ASSIGNMENT_REQUIREMENTS.md)
- [Architecture](./docs/ARCHITECTURE.md)
- [Context architecture](./docs/CONTEXT.md)
- [Offer](./docs/OFFER.md)
- [Rules](./docs/RULES.md)
- [Autonomy](./docs/AUTONOMY.md)
- [Failure modes](./docs/FAILURES.md)
- [Implementation and evaluation results](./docs/RESULTS.md)
- [Claims register](./docs/CLAIMS.md)
- [Evaluation methodology](./docs/EVALUATION.md)
- [Evidence index](./EVIDENCE_INDEX.md)
- [Final validation report](./FINAL_VALIDATION_REPORT.md)
- [Owner controls](./docs/OWNER_CONTROL.md)
- [Product delivery](./docs/PRODUCT_DELIVERY.md)
- [Sanitized replay policy traces](./traces/stage1-replay-policy-examples.json)
- [Sanitized practice/graded observations](./traces/operator-run-observations.json)
- [Memory evidence status](./memory/README.md)

## Original and reused code

The repository does not contain a verifiable copy or commit history of the
Week 2 Halden Trail Harness project. Product 1 is registered as a development
candidate and cites `WEEK2_HARNESS_PATH` only as an optional external evidence
source; this documentation does not claim that the external code or evidence was
verified to be part of this repository.

Northstar Week 3 components developed or added in this repository include the
registry-driven operator workflow, durable event queue and scheduler, SQLite
persistence, approval and kill-switch controls, context assembly, memory store,
policy engine, deterministic replay/evaluation runners, owner CLI, and local
Product 2 manual-review lifecycle. The exact provenance of individual
pre-existing helpers cannot be established from the repository alone and remains
unknown unless the owner provides the source history or Week 2 repository.

External frameworks and libraries listed by `package.json` are:

- [TypeScript](https://www.typescriptlang.org/) for the implementation/build.
- [Zod](https://zod.dev/) for registry/runtime schemas.
- [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)
  for the MCP/Relay implementation.
- [dotenv](https://github.com/motdotla/dotenv) for optional environment loading.
- Node.js standard libraries for HTTP, filesystem, crypto, and operating-system
  integration, including the built-in `node:sqlite` database module.
