# Owner Control Surface

The local owner interface is a CLI. It uses the existing SQLite approval queue,
file-backed kill switch, event queue, goal snapshot, and usage/cost measurements.
It does not expose a web dashboard and does not contact external services.

## Commands

```text
help
status
approvals
approval <id>
approve <id> [note]
reject <id> [note]
pause <reason>
resume
goals
usage [all|operational|evaluation|replay]
exit
```

- `status` shows scheduler state, kill-switch state, pending approvals, event
  counts, calendar counts, goal progress, and recovery state.
- `approvals` lists pending requests without checkpoint arguments or message bodies.
- `approval <id>` inspects a safe request summary: IDs, action, requester,
  prospect/product, reason, evidence summary, rule version, status, and timestamps.
- `approve` or `reject` records an explicit owner decision. Invalid IDs,
  unauthorized actors, and duplicate finalized decisions are rejected.
- `pause <reason>` engages the kill switch and records the owner and timestamp.
- `resume` explicitly disengages the kill switch and records the owner and timestamp.
- `goals` reports target, achieved qualified calls, remaining calls, bookings,
  pending work, and failed work.
- `usage` reports recorded model measurements. It separates measured, estimated,
  zero-mock, and unavailable cost data.

## Approval lifecycle

1. A workflow checkpoint creates a pending approval with a serialized checkpoint.
2. The owner lists and inspects the request.
3. The owner explicitly approves or rejects it.
4. The decision and timestamp are stored atomically in SQLite.
5. Once finalized, repeating the decision cannot silently change or replay it.
6. An interrupted external action remains indeterminate and requires reconciliation.
   The control surface does not rerun an already finalized approval.

Approvals never bypass the policy engine or kill switch. Approval decisions made
while paused are recorded but do not execute action. Resume does not automatically
execute an action that was already finalized.

## Kill-switch behavior

Pause stops new workflow/tool actions at the executor and prevents the scheduler
from claiming due events. Existing pending events remain in SQLite and are not
deleted. Read-only status, approval listing, goal reporting, and usage reporting
remain available.

Pause state is persisted in `KILL_SWITCH` and survives restart. Restart does not
resume autonomous work. Explicit `resume` removes the active pause and records
the audit decision. Approval checkpoints and policy checks still apply after
resume.

The kill switch does not prove an exact external stop-within-seconds guarantee
for an already-running live side effect. The executor checks the switch before
turns and at tool boundaries; live external reconciliation remains necessary.

## Goal and usage reports

The goal report counts distinct qualified prospects with sandbox bookings for
the qualified-call metric. It does not count attempts, unqualified bookings, or
duplicate bookings.

Usage/cost reports read `cost_measurements` from SQLite. Mock providers record
`zero_mock`; OpenRouter records measured billing only when the provider supplies
it, otherwise estimated or unavailable. The CLI never calls an external billing
service.

`operational`, `evaluation`, and `replay` scopes are report categories, not
proof that a run was externally measured. Missing token or cost fields remain
`null` and are never converted into a successful cost claim.
