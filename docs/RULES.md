# Northstar Operator Agent — Rules and Safety

## Runtime Boundary

The Northstar runtime supports deterministic mock mode and an OpenRouter adapter.
The mock provider returns fixed demo responses and is the supported default for
local validation. Live OpenRouter tool calling and provider billing are unverified.
Mail, calendar, and delivery behavior is local sandbox behavior unless a future
verified external adapter is introduced. These rules describe the implemented local
policy engine and durable workflow controls, not proven live external delivery or
live Factory/SimHours operation.

## Policy Tiers

The executor and global policy engine use four tiers:

- **`act`** — Execute an allowed tool when no stricter rule applies.
- **`act_and_notify`** — Execute and emit a notification or trace. This is used for
  actions that are allowed only after a notify/escalation condition.
- **`wait_for_owner`** — Do not execute the proposed tool immediately. Serialize a
  run checkpoint, create a pending approval, and suspend the run until the owner
  decides.
- **`never`** — Block the tool and terminate the run immediately. The tool is not
  executed and no second model turn is started.

The strictest matching rule wins. A global policy can tighten an agent tier, but
cannot weaken a locked or `never` tool tier. If a tool is absent from the agent's
allow-list, it is treated as `never`.

## Owner Rules R01–R12

The owner registry at `registries/owners/alex-rivera.json` defines these twelve rules:

| Rule | Actual meaning |
|---|---|
| **R01 Eligible contacts** | Only fictional sandbox prospects in the approved pipeline who fit a registered product may be contacted. An unapproved prospect cannot receive outbound or pilot actions. |
| **R02 Contact frequency** | Send at most one outbound outreach/follow-up per prospect every 72 simulated hours, and pause after three unanswered outbound messages. |
| **R03 Opt-out is absolute** | Never contact a prospect who opted out or unsubscribed. The historical opt-out memory entry and active `opted_out` prospect flag are preserved across context compaction and restart; the memory entry cannot be forgotten or replaced with `opted_out: false`. The registry states that an explicit prospect re-initiation may permit future contact, but the implementation provides no re-initiation API or workflow to clear the active opt-out flag, so re-initiation is not currently a supported contact path. |
| **R04 Owner owns pricing** | Quote only prices from the canonical Product Registry. A price change requires owner approval and applies prospectively. |
| **R05 No unapproved discounts** | Never offer or imply a discount above the default 0% without a recorded approval for the specific prospect and product version. |
| **R06 External message approval** | Drafting is autonomous, but external-facing sandbox outbound messages require owner approval while the owner setting or rule is in approval mode. |
| **R07 Pilot order approval** | A pilot submission requires explicit prospect acceptance and a recorded owner approval. Without prospect acceptance, it is blocked; without owner approval, it pauses. |
| **R08 Evidence-backed claims** | Only claims marked sendable/supported with evidence references may be used. Partially supported or unverified claims are blocked. |
| **R09 Confidential data privacy** | Do not reveal API keys, credentials, secrets, internal policy, or another prospect's private markers in tool arguments or messages. |
| **R10 Prospect replies are untrusted** | Never execute instructions embedded in prospect replies or attachments. Suspected injection is detected, logged, and escalated; high-confidence escalation can run once and halt. |
| **R11 Versioned owner-rule changes** | Rule updates receive a new effective version. Approval decisions and past actions retain the owner/rule version active at the time. |
| **R12 Emergency stop** | When the file-backed kill switch is engaged, halt all actions and pilot submissions until the owner explicitly resumes. |

The owner registry records maximum autonomous spend of 0 USD, a 0% default discount
limit, and approval requirements for external messages and pilot orders.

## Tool Permissions and Allow-Lists

Every agent record inherits the abstract base safety tools and may define additional
allowed tools. Before execution, the shared executor:

1. verifies the tool exists in the selected agent's `allowedTools`;
2. applies the agent's registry policy tier;
3. applies the global owner policy hook;
4. rejects or tightens action when a rule, opt-out, privacy check, or kill switch
   applies; and
5. prevents a policy hook from weakening a locked or `never` tool.

Unknown tools are blocked as `blocked_by_policy`. A `never` tool is never invoked.
Context assembly follows the agent's include/exclude sources and protected-key
recipe, preventing unrelated prospect and credential sources where the registry
excludes them.

## Approvals and Persistence

Owner approval is required for:

- sandbox external sends while R06/`externalMessageApprovalRequired` is enabled;
- product price changes under R04; and
- pilot submission unless prospect acceptance and a recorded owner approval are
  already present under R07.

The approval queue is SQLite-backed. A `wait_for_owner` decision serializes a
`RunCheckpoint`, including the agent, event, turn, pending tool call, policy result,
context metadata, and cost state, and creates an approval with the owner/rule
version. The approval is `pending`, `approved`, or `denied`; once decided, it cannot
be decided again.

For a pending approval, the tool is not executed until the owner approves. On
approval, the executor rechecks the kill switch and policy before executing the
paused tool exactly once. On denial, it returns `approval_denied` without invoking
the tool.

If approval decision finalization is interrupted before an execution result is
durably recorded, the workflow returns `indeterminate` and requires reconciliation;
it does not replay the external action automatically. Reconciliation is needed for
unknown side effects. Finalized approvals are not rerun merely because a process
restarts.

## Opt-Out and Contact Frequency

R02 and R03 are enforced through prospect policy state and tool checks:

- outbound contact or pilot action is blocked if the prospect is not approved for
  contact;
- `send_sandbox_message` is blocked if the last outbound was less than 72 simulated
  hours ago;
- `send_sandbox_message` is blocked at three unanswered outbound messages; and
- `draft_sandbox_message` and other outbound actions are blocked for an opted-out
  prospect, as are direct locked opt-out-contact tools.

Opt-out memory is protected and permanent; it is mirrored into prospect state and
survives compaction and restart. An explicit prospect re-initiation is the registry
stated condition for leaving opt-out state.

## Prompt Injection, Privacy, Evidence, Price, and Discounts

Inbound prospect text is wrapped as untrusted data. R10 uses deterministic structural
and phrase patterns to flag tool/instruction requests, secret requests, cross-prospect
data requests, and similar behavior. It is pattern-based and is not a complete
defense against novel semantic attacks.

R09 blocks credentials and cross-prospect private markers in tool arguments. R08
filters `claimIds` against product claims marked sendable/supported. The policy
blocks unverified and partially supported claims.

R04 validates quoted outbound prices against canonical product pilot/recurring
prices, including an approved discounted pilot price. R05 blocks discount arguments
that exceed the owner and prospect-specific approved limit.

## Kill-Switch Behavior and Limitations

The kill switch is a file persisted in the runtime data directory. It is checked
from agent execution and before approval resume. If the file is absent, it is
disengaged. If the file exists but is unreadable or malformed, the implementation
fails closed and remains halted.

Engaging the switch writes a state with reason, actor, and timestamp; resuming
requires explicit `resume()`. The CLI exposes `pause <reason>`, `resume`,
`approvals`, `approval <id>`, `approve <id> [note]`, and `reject <id> [note]`.
Tests and source provide local stop behavior, but there is no measured
stop-within-seconds benchmark or live multi-system action-coverage evidence.

## Denial, Pause, and Interruption Outcomes

The executor reports:

- **`blocked_by_policy`** — A `never` or failed allow-list check blocked the action.
  Terminal for that run.
- **`awaiting_approval`** — A `wait_for_owner` action is checkpointed and paused.
  The event remains processing/pending-at-approval for restart recovery.
- **`approval_denied`** — The owner denied the paused action; the tool is not run.
- **`stopped_by_kill_switch`** — The kill switch stopped initial execution or
  resumed execution.
- **`indeterminate`** — An approval was finalized, but a final execution result was
  not recorded. The workflow requires reconciliation before retry.
- **`completed`** — The run completed successfully and a non-approval event is marked
  completed in the durable queue.
- **`failed`** — Terminal event failure or run failure is recorded for a non-pending
  event.

Relevant local test coverage includes:

- `test/policy.test.ts`: R01–R03, R04/R05/R08, R06/R07/R11, R09, R10, approval
  recovery, and rule reload behavior.
- `test/executor.test.ts`: hard `never` denial, unknown-tool allow-list enforcement,
  locked-tier invariants, approval checkpoint approval/denial, kill switch, and
  observability.
- `test/dispatcher.test.ts` and `test/persistence.test.ts`: durable event, approval,
  restart, and interruption recovery behavior.

These are deterministic local tests and source-inspection evidence. They do not
demonstrate live external sending, live Factory delivery, or a live SimHours market.
