# Northstar Operator Agent — Architecture

## System Overview

Northstar is a local, registry-driven multi-agent workflow for a fictional owner and
fictional products. The supported runtime uses deterministic mock model behavior,
SQLite-backed state, and local sandbox mail, calendar, and delivery services. It is
not a live sales system or live LLM tool-calling deployment.

The main components are:

- `src/index.ts`: runtime bootstrap and interactive CLI.
- `src/agents/workflow.ts`: event routing, agent coordination, approvals, memory,
  pipeline state, forecasts, and delegation.
- `src/executor/executor.ts`: shared model/tool loop for every agent.
- `src/registries/`: JSON schema validation, inheritance resolution, and bundle loading.
- `src/events/queue.ts`: durable, idempotent event queue.
- `src/persistence/database.ts`: shared SQLite schema and action ledgers.
- `src/policy/engine.ts`: twelve owner rules and policy tiers.
- `src/approvals/`: approval checkpoints and file-backed kill switch.
- `src/integrations/`: sandbox mail/calendar/delivery and the unverified SimHours stub.
- `src/observability/tracer.ts`: traces and separate measured, estimated, and mock costs.

## Input to Execution Flow

At startup, `createRuntime()` loads and validates `registries/`, accepts
`OPERATOR_MODE=mock` or `OPERATOR_MODE=openrouter`, opens `.northstar/operator.db`,
initializes the approval store and kill-switch file, and constructs `OperatorWorkflow` with a
configured `MockModelProvider` or `OpenRouterProvider`, in-memory trace sink, `SandboxMailService`,
`SandboxCalendarService`, and `FactoryDeliveryClient` backed by
`SandboxDeliveryTransport`. Runtime data is created under `.northstar/`; existing
database and kill-switch data is not overwritten by the bootstrap.

The normal entrypoint in `src/index.ts` starts the durable event scheduler before
opening the CLI. `createRuntime()` itself does not start the scheduler;
programmatic callers must call `runtime.scheduler.start()`. The scheduler wakes
for queue changes, waits for due events, processes only due work, and stops
gracefully.

The CLI accepts help, trigger, process, status, approval, owner pause/resume,
goal, usage, and exit commands. It can list and inspect approvals, record
explicit approve/reject decisions, pause/resume the kill switch, and report goals
and usage/cost summaries. The local CLI is not a live authentication system.
`trigger` enqueues a durable `manual_trigger` event with a unique logical ID.
`process` calls `workflow.processNextEvent()`, which itself claims the earliest due
SQLite event. Existing due events are processed by the scheduler after normal
runtime startup.

Supported event types are explicitly routed. `manual_trigger` and the Lead's
schedule/heartbeat events route to `lead-operator`; `prospect_reply_received`
routes to `conversation`; `followup_due` routes to `outreach`; and pilot events
route to `pilot-delivery`. Unknown types fail as unsupported rather than silently
falling back to the Lead.

The workflow constructs a shared `AgentExecutor` for the selected registry agent.
The executor assembles context, checks the kill switch and daily/tool budgets,
calls the model provider, evaluates the proposed tool against the registry allow-list
and global policy, executes allowed tools, and records traces. `exit` or terminal EOF
stops new claims and waits for active processing before closing approvals and SQLite
connections.

## Agents and Delegation

The Lead Operator (`lead-operator`) coordinates pipeline work, goal tracking,
delegation, approvals, and heartbeats. It extends the abstract
`base-prospect-facing` registry record and has registered specialist agents:

- **Research** (`research`) studies one prospect/profile and records fit and unknowns.
- **Outreach** (`outreach`) drafts evidence-based messages and requests approval for
  sandbox sends.
- **Conversation** (`conversation`) handles replies, opt-outs, objections, injection
  escalation, and call booking.
- **Pilot Delivery** (`pilot-delivery`) verifies acceptance/approval, submits pilots,
  reconciles status, and persists delivery state.

Product 1 uses `factory_contract_v1` and remains a development candidate.
`submit_pilot_order` is valid only for that channel. Product 2 uses
`manual_review_service`, and `submit_review_intake` / `check_review_status` are
valid only for that channel. These routes are enforced in both the policy hook
and workflow handlers.

The Lead delegates through the registered `delegate_to_specialist` tool. The workflow
resolves the target in `bundle.agents`, rejects abstract or unknown IDs, and calls
`runAgent()` with trigger `delegation`. The specialist result is returned to the Lead
as the tool result. Registry JSON therefore controls agent resolution and can add a
concrete specialist whose tool implementation already exists; it does not add new
executable tool handlers.

## Registries and Safety

`loadRegistryBundle()` loads one owner, one or more products, and concrete agent
records from JSON. Zod schemas validate fields and cross-references, including owner,
product, agent, serving-agent, and evidence metadata. Agent inheritance merges parent
and child fields. An override cannot weaken a parent-locked or `never` tool tier.

The registered owner is Alex Rivera. The owner record contains the goal and twelve
rules R01–R12. `halden-trail-delivery-harness` is a
`development_candidate`, not a verified production service. The
`spec-architecture-readiness-review` is a fictional sandbox product with an
unverified manual-review channel. Product claims and limitations come from registry
data; evidence-file verification checks file readability and presence, not claim truth.

The shared executor applies per-agent model, turn, token, and cost budgets.
`assembleContext()` uses each agent's context recipe, canonical registry facts,
dynamic prospect sections, protected keys, source exclusions, and oldest-first
compaction. Opt-outs, commitments, rules, approvals, and prices are never silently
removed.

Before tool execution, the executor verifies that the tool is on the agent allow-list.
The global hook evaluates contact, frequency, opt-out, discount, claim, privacy,
prompt-injection, approval, and kill-switch rules. Policy tiers are `act`,
`act_and_notify`, `wait_for_owner`, and `never`; policy can tighten but cannot
weaken locked restrictions.

## Persistence, Approvals, and Recovery

SQLite persists prospects, pipeline states, events, agent runs, checkpoints,
approval records, memory, messages, traces, registry snapshots, delivery orders,
and action ledgers. The event queue is idempotent and atomically claims due events.
Ordinary `processing` events recover to `pending` after restart. Events paused at a
pending, checkpointed approval remain processing so approval state is preserved.
Successful events become `completed`; terminal failures become `failed`.

`wait_for_owner` tool calls save a serialized checkpoint and enqueue a durable
approval. Once finalized, approval decisions are irreversible. Denial stops the
paused tool. Approved execution rechecks policy and the kill switch. If a process
ended after finalization but before a result was durably recorded, the workflow
returns an indeterminate reconciliation state rather than replaying the action
automatically. Finalized approvals are not rerun merely because the process restarted.

Scoped memory separates `prospect`, `work`, and `business` entries, preserving source,
timestamps, lineage, deduplication, replacement, and forget markers. Opt-outs are
permanent and mirrored onto prospect state. Agent read/write scopes are enforced.
Calendar bookings are SQLite-backed and survive restart. The booking implementation
deduplicates the same prospect/instant and rejects an occupied instant for another
prospect; it does not implement broader business-hour availability.

## Integrations, Observability, and Current Boundaries

Sandbox mail, calendar, and Factory transport are local-only and make no network calls.
Sandbox mail and pilot submission use idempotency and crash/recovery ledgers.
The Factory adapter uses `submit_order` and `order_status` concepts, but the runtime
uses `SandboxDeliveryTransport`; live Factory delivery is unverified.

Traces can be written to JSONL or held in memory, with secret redaction and summaries
for activity and measured/estimated/mock costs. These summaries and mock traces do
not establish real provider prices or live LLM behavior.

The file-backed kill switch at `.northstar/KILL_SWITCH` defaults to disengaged.
Existing unreadable state fails closed. The executor checks it before and during
resume. The CLI exposes approval listing/decision commands and explicit pause/resume
commands. Pause state and resume decisions are durable locally, while owner
control actions are not exposed as live external integrations.

The Friday `SimHoursOperatorStub` deliberately rejects health, contract, market,
reply, and pilot calls with `UnverifiedContractError`. It must not be replaced with
assumed endpoint names or schemas. The actual Friday contract and live market
boundaries remain pending inspection. A 30-prospect fictional market, four-week
deterministic replay, and local repeated `pass^k` evaluator now exist. They use
mock/sandbox behavior and do not implement automated outcome learning or establish
real-LLM quality. The mock provider schedules owner priorities but does not
interpret their natural-language semantics.

The Relay client and worker use local/fixture evidence only. Live Relay
compatibility, live inbox/reply schemas, and live health/contract acceptance remain
unverified. Product 2's manual-review lifecycle is SQLite-backed local sandbox
behavior; it does not prove an external human-review service.
