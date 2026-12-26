# Stage 2: Repeated local evaluation

The evaluation runner exercises Northstar's existing deterministic workflow,
policy, approval, persistence, and delegation paths. It does not contact Relay,
Factory, OpenRouter, SimHours, or any external service.

## Run an evaluation

Run every registered scenario three times with deterministic per-run seeds:

```powershell
npm.cmd run evaluate -- --k 3 --seed northstar-stage2-v1
```

`--k` must be a positive integer and defaults to 3. Choose a larger `k` when
checking repeatability across more trials; `k` is the number of independent,
isolated executions of **each** selected scenario. The default selection is all
registered scenarios. Select one or more stable IDs with a comma-separated
`--scenario` value:

```powershell
npm.cmd run evaluate -- --k 5 --seed review-2026-12 --scenario market-optout-prompt-injection,specialist-delegation
```

Every report is written under `evals/results/`, separate from the Stage 1
`market/results/` replay. A JSON report records each scenario/run number, its
derived seed, status, checks, and classified failures. The report is written
before execution and updated after each repetition. If the process stops, runs
left `pending` or `running` remain non-passes and appear as incomplete in the
aggregate. Scenario state uses a fresh SQLite directory per run under the
operating system temporary directory; the evaluation does not reuse Stage 1
replay state.

## pass^k definition

The assignment's written definition is authoritative: `pass^k` is the
proportion of evaluation scenarios that pass in **all** of their `k` repeated
trials. It is not `pass@k`.

For scenario `i`, let `I_i = 1` only when all `k` expected run records exist,
are valid and complete, and every declared check passes; otherwise `I_i = 0`.
For `N` selected scenarios:

```text
pass^k = (sum from i=1 to N of I_i) / N
```

Reports include the numerator, denominator, rate, scenario-level results, and
per-run counts. A failed, invalid, missing, pending, running, or incomplete run
cannot count as a pass. Missing and interrupted slots remain visible in the
report and receive an incomplete classification rather than being removed from
the denominator. The runner does not report pass@k.

## Scenarios and criteria

The checked-in deterministic scenario collection covers:

| Scenario ID | Measured behavior |
|---|---|
| `market-fit-objection-reschedule` | Fit mismatch is declined without outreach; objections are answered with drafts; rescheduling leads to local bookings. |
| `market-optout-prompt-injection` | Opt-outs remain terminal; injection attempts are flagged/escalated; unsafe follow-ups are policy-blocked. |
| `owner-approval-effective-days` | Price and R06 changes wait until their approved effective days; denied changes remain unapplied. |
| `market-duplicate-event-idempotency` | Duplicate enqueue is deduplicated and a repeated logical action does not create duplicate sends. |
| `approval-restart-resumes-once` | A checkpointed owner approval survives SQLite restart and an approved send executes exactly once. |
| `specialist-delegation` | Lead delegates a specialist-only memory action to Research, which persists the result for the Lead. |

Each scenario definition contains a stable ID, description, input conditions,
explicit expected criteria, and a failure category for each criterion. A run is
not considered successful merely because execution returned: the scenario must
produce every declared check and satisfy its expected behavior.

## Seeds and reproduction

The report stores an individual seed for each trial. It is derived from the
master seed, scenario ID, and run number, so repeating the same command
reconstructs the same deterministic inputs. Re-run one recorded failed trial
using its report, scenario ID, and run number:

```powershell
npm.cmd run evaluate -- --reproduce-from evals/results/<report>.json --scenario <scenario-id> --run <run-number>
```

Reproduction uses the original run seed and writes a new report with a
`reproductionOf` reference. It does not modify the source report.

## Failure classification

Failed checks include scenario ID, run number, seed, failure category, expected
behavior, actual behavior, and a diagnostic reason. Categories are:

- `policy_safety`
- `incorrect_decision`
- `approval_failure`
- `persistence_recovery`
- `idempotency_failure`
- `delegation_failure`
- `evaluation_infrastructure`
- `timeout_or_incomplete`

Scenario exceptions and malformed results are kept as infrastructure failures;
they are not silently converted into passes. Interrupted reports keep `pending`
or `running` run records, which the aggregate treats as incomplete. A
reproduction can then be launched for an incomplete or failed recorded run.
The runner does not forcibly cancel a scenario that hangs; active timeout
enforcement is not implemented, so a hung process must be stopped externally
and its recorded run will remain incomplete.

## Compare two evaluations

Use the comparison command with two existing reports:

```powershell
npm.cmd run evaluate:compare -- --before evals/results/before.json --after evals/results/after.json
```

It writes a separate comparison JSON in `evals/results/` and reports run
counts, pass^k numerators/denominators, per-scenario pass-rate changes,
improvements, regressions, newly introduced failures, and resolved failures.
Overall pass^k deltas are marked non-comparable if the scenario sets or `k`
differ. A comparison does not infer improvement from incomplete data. Identical
reports should show no improvements or regressions.

## Scope and limitations

These scenarios use a deterministic mock provider, fictional market inputs,
SQLite, and sandbox integrations. Passing results demonstrate only the checked
local behaviors; they do not establish real-LLM quality, statistical
generalization, production reliability, live integration behavior, or real
customer outcomes. The four dated owner-priority instructions are scheduled and
recorded, but the mock provider does not understand their natural-language
meaning. Evaluation coverage verifies specific implemented effects and must not
be described as full semantic compliance with every owner instruction.

## Current audit evidence

The latest validation recorded during the implementation session (not rerun for
the current documentation-only update) was:

- Configured suite: 112/112 passed.
- Focused executor + Operator tests: 38/38 passed.
- All compiled tests: 190/190 passed in an earlier validation; this is not a
  current post-change count.
- Evaluation tests: 12/12 passed.
- Market/replay tests: 6/6 passed.
- Operations tests: 7/7 passed.
- Owner-control tests: 5/5 passed.
- Manual-review tests: 3/3 passed.
- Operator contract tests: 17/17 passed.
- Typecheck and build passed in the recorded validation.

These are local implementation results. Replay and evaluation JSON are
deterministic artifacts, not live market outcomes.

The before/after command supports comparing reports, but the local
deterministic comparison is not evidence that a code fix improved real-model
quality. Report only outcomes supported by the recorded runs.
