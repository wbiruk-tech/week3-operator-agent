# Northstar Operator Agent — Architecture

## Purpose and execution path

Northstar is a fictional-business workflow with local SQLite persistence and
sandbox integrations. Its runtime can use deterministic mock behavior or an
OpenRouter provider. OpenRouter has been exercised in practice/graded attempts,
but observed failures and incomplete results mean this is not a verified
end-to-end autonomous sales service. See [the sanitized run observations](../traces/operator-run-observations.json).

`src/index.ts` loads and validates JSON registries, opens SQLite, constructs
`OperatorWorkflow` and its services, then starts the event scheduler for the
normal CLI entrypoint. The durable queue atomically claims due events.
`src/agents/workflow.ts` routes event types and runs the selected agent through
the shared `AgentExecutor` in `src/executor/executor.ts`. The executor builds
context, checks limits and the kill switch, calls the configured provider,
checks each proposed tool against the agent allow-list and global policy, then
records traces. Unknown event types fail rather than defaulting to the Lead.

## Agents: split, rationale, trade-offs

| Agent | Responsibility and reason for split | Trade-off |
|---|---|---|
| Lead Operator | Pipeline coordination, goal/forecast, escalation, and specialist delegation. | Central routing gives one accountable coordinator but adds turns and can stall on a bad proposal or turn limit. |
| Research | Prospect fit and discovery. | Keeps research separate from outreach, but depends on accurate prospect context. |
| Outreach | Evidence-based message drafting and approval-gated sending. | Separates outbound risk; an owner decision adds latency. |
| Conversation | Replies, objections, opt-outs, and prompt-injection escalation. | Keeps untrusted inbound data in a specialist path; handoffs can lose context if inputs are absent. |
| Pilot Delivery | Acceptance/approval checks, pilot submission, and status reconciliation. | Isolates consequential delivery; depends on verified channel behavior, which is not available for live Factory. |

Each concrete agent resolves from `registries/agents/` through the
`base-prospect-facing` parent. Registry JSON configures roles, context recipes,
budgets, memory scopes, and allowed tools. A registry can select only source
handlers that already exist; adding a new executable tool still requires code.
Delegation allows specialist-only capability while increasing model calls,
latency, and failure surface. The controlled tests compare capability paths,
not real-LLM quality.

## Persistence and recovery

`src/persistence/database.ts` owns the SQLite schema for events, traces,
checkpoints, approvals, memory, pipeline state, sandbox messages, calendar, and
idempotency/action ledgers. The event queue claims and finalizes due work
durably. On restart, ordinary interrupted events can recover; events awaiting a
checkpointed approval remain paused. A finalized approval is not automatically
replayed after a crash; uncertain external actions require reconciliation.
Sandbox sends and local bookings use idempotency, but this does not guarantee
exactly-once behavior at an external service.

Memory currently has `prospect`, `work`, and `business` scopes, with
source/timestamp and replacement/forget lineage. It does not provide distinct
`person` and `system` scopes. No provenance-verified memory export is committed;
see [`memory/README.md`](../memory/README.md).

## Policy, approval, and stop

The global policy engine applies twelve owner rules and four tiers:

- `act`: run an allow-listed, policy-permitted local action.
- `act_and_notify`: run the permitted action and record/notify the owner.
- `wait_for_owner`: persist a checkpoint and wait for a durable decision.
- `never`: block the action.

Policy may tighten a registry tier, never weaken locked restrictions. Opt-outs
are protected and terminal in local policy. Approval decisions are durable and
irreversible; approved actions re-check policy and the kill switch before
execution.

The owner pause is a file-backed kill switch checked by the executor and action
paths. CLI shutdown stops new scheduler claims, waits for active work, then
closes services and SQLite. Relay `stop` is a separate Operator contract path;
its live behavior is not claimed from local tests alone.

## Integrations and evidence boundary

Sandbox mail, calendar, and Factory-shaped delivery are local-only. Product 1
is a development candidate; Product 2 uses a local manual-review lifecycle.
OpenRouter model calls and failures have been observed, but billing and
reliable live completion are unverified. Relay/World MCP runs have produced
failed or deferred live replies; no successful live World action or completed
graded outcome is established. Friday SimHours remains a refusal-only stub
until the released contract is verified. Local replay/evaluation results are
deterministic fictional evidence, not live Market Week outcomes.
