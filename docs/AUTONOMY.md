# Northstar Operator Agent — Autonomy

Autonomy describes how much work proceeds without owner involvement; it is not
proof of model capability or safety. Northstar is a registry-driven local
workflow with automatic event scheduling, specialist delegation, durable
approvals, opt-out protection, and a file-backed kill switch. It is not
production-ready or L5.

## What may act, wait, or never act

| Policy tier | Runtime behavior | Existing trace evidence |
|---|---|---|
| `act` — bounded autonomous work | Executes an allow-listed tool after policy checks. This is appropriate only for actions permitted by owner rules; it does not mean arbitrary external actions. | **Replay only:** [Stage 1 trace extract](../traces/stage1-replay-policy-examples.json), source line 76 shows `update_pipeline_state` succeeded under `act`. |
| `act_and_notify` — act and notify | Executes the permitted action and notifies/records it for owner visibility. | **Replay only:** same extract, source line 116 shows `record_opt_out` succeeded under `act_and_notify`. |
| `wait_for_owner` — pause for approval | Saves a checkpoint and waits for an explicit durable decision; an approved action rechecks policy before execution. | **Replay only:** same extract, lines 78–79 show `awaiting_approval`, then `approval_granted`. |
| `never` — refuse | Blocks the proposed action. Locked prohibitions cannot be weakened by an agent or hook. | **Replay only:** same extract, source line 120 shows a sandbox send blocked under `never`. |

These are deterministic fictional replay traces, not live safety guarantees.
The approved replay send stayed in the sandbox. **No live trace demonstrates
successful World/Factory/customer action or end-to-end stop latency.** The
sanitized observed live failures are listed in
[operator run observations](../traces/operator-run-observations.json); they are
not positive autonomy evidence.

The owner can inspect, approve, or reject durable requests and pause/resume the
local kill switch. `opted_out` is terminal in the workflow; a re-initiation
path is not implemented. On shutdown, the scheduler stops claiming new work
and waits for active processing. These are implementation claims supported by
local tests, not live multi-system guarantees.

## Assessment

Northstar combines specialist collaboration with bounded local autonomy (roughly
L2–L4 depending on the action). Consequential sends, pilot submissions, and
other approval-required actions wait for the owner. Never-tier actions are
blocked. Local replay and tests do not justify unattended operation, real
customer contact, or a claim of safe live autonomy.

**Reference:** Feng, K. J. Kevin, David W. McDonald, and Amy X. Zhang. “Levels
of Autonomy for AI Agents.” *arXiv:2506.12469*, 2025.
https://arxiv.org/abs/2506.12469
