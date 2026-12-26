# Northstar Operator Agent: Autonomy

## Model and levels

Feng, McDonald, and Zhang define autonomy as how much an agent operates without user involvement. Autonomy is a design choice—not model capability or proven safety. Higher autonomy may improve efficiency while increasing risks from errors, privacy loss, and consequential actions.

- **L1 — User as operator:** User directs each task; agent assists.
- **L2 — User as collaborator:** User and agent plan, execute, and delegate together.
- **L3 — User as consultant:** Agent does most work and seeks advice when needed.
- **L4 — User as approver:** Agent handles lower-risk work; owner approves consequential actions.
- **L5 — User as observer:** Agent operates with minimal routine user involvement.

## Northstar today

Northstar combines specialist collaboration (L2) with automatic local event scheduling. The normal runtime wakes for queued work, claims only due events, dispatches them through the existing workflow and policy checks, and waits for active processing during shutdown. SQLite persists scheduled events, checkpoints, approvals, sandbox messages, calendar bookings, and action idempotency records. Startup recovers ordinary in-flight events while preserving checkpointed owner approvals.

Only provider failures before a successful model turn or tool action are automatically retried. Retries use bounded exponential backoff and stop after three attempts; other failures remain terminal and visible. Calendar bookings persist across restart, deduplicate the same prospect and time instant, and reject a time instant already booked by another prospect. Goal progress counts distinct prospects with qualified bookings and reports the configured target, remaining calls, and achieved state.

Owner controls include twelve rules (R01–R12), protected opt-outs, approvals, SQLite checkpoints, and a kill switch. Rules cover prospect approval and contact limits, pricing and evidence, privacy, prompt injection, and emergency stops. Re-initiation after opt-out is not implemented. The CLI now lists/inspects/approves/rejects durable approvals and pauses/resumes the kill switch.

Northstar is **not L5 or production-ready**. Local scheduler, retry, restart, calendar, and goal behavior are exercised with deterministic mocks and a controllable clock; this does not demonstrate real-LLM reasoning, real customer outcomes, or reliable external services. Live mail, Factory delivery, and SimHours integrations are unverified. Calendar conflict handling is exact-instant only; business hours and wider availability constraints are not configured. Automated outcome learning remains missing. The mock provider does not interpret all natural-language owner priorities. Local safeguards and evaluation results do not establish safe unattended operation.

Live Relay compatibility and live health/contract verification are unresolved.
Local Operator `describe` tests prove only the local handler and test envelope,
not acceptance of the endpoint response by SimHours. The submission window may
be closed, and no live practice or graded transaction is claimed.

The local end-to-end Stage 3 demonstration is `npm.cmd run stage3:demo`. It uses temporary SQLite state and makes no external service calls. The normal `npm.cmd start` entrypoint starts the scheduler, while programmatic `createRuntime()` callers must explicitly start it.

**Reference:** Feng, K. J. Kevin, David W. McDonald, and Amy X. Zhang. “Levels of Autonomy for AI Agents.” *arXiv:2506.12469*, 2025. https://arxiv.org/abs/2506.12469
