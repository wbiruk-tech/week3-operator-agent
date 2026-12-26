# Northstar Operator Agent — Context

## Assembly rules

`src/agents/workflow.ts` passes the owner, an optional product, and dynamic
prospect sections to `assembleContext()` in `src/context/assembler.ts`.
`registries/agents/*.json` supplies each resolved agent's allow-list,
`contextRecipe`, and memory read/write scopes. This table describes sources
that the current code can actually provide, not merely names listed in a
registry recipe.

Every agent recipe includes canonical `owner_record` and `owner_rules`. The
canonical `active_product_record` is included only when the caller supplies a
valid `productId`; `start_session` currently does not supply one. With a
`prospectId`, workflow may add a single-prospect profile, latest inbound
conversation, and protected opt-outs/commitments. Recipes gate those dynamic
sections. The event/user prompt is separate from assembled context; event
payloads are labelled untrusted by the Operator handler.

The configured `maxTokens` below is an estimated context budget, not a provider
token guarantee: `estimateTokens()` uses `ceil(character_count / 4)`. Oldest
non-protected sections are removed first. Protected keys are never compacted;
the assembler throws if protected content alone exceeds the limit.

## Per-agent context and memory

| Agent | Context sources available in current code | Budget | Memory scopes read → written | Additional writes |
|---|---|---:|---|---|
| Lead Operator | Owner record/rules; product only with `productId`. Prospect profile/conversation/protected entries are built only when a prospect is supplied, but are not in this recipe's include list. | 4,000 estimated tokens | `prospect`, `work`, `business` → `work`, `business` | Pipeline transitions, goal forecasts, delegation, owner requests. |
| Research | Owner record/rules; conditional product and prospect profile. | 2,500 | `prospect`, `business` → `prospect` | Prospect research/memory notes. Its registry also lists `send_sandbox_message`; policy and approval gates still apply, so the role label alone does not prohibit sending. |
| Outreach | Owner record/rules; conditional product, prospect profile, and latest conversation. | 2,800 | `prospect`, `work`, `business` → `prospect`, `work` | Drafts and approval-gated sandbox sends. |
| Conversation | Owner record/rules; conditional product, prospect profile, latest conversation, and protected opt-out/commitment entries. | 3,200 | `prospect`, `work`, `business` → `prospect`, `work` | Drafts, approval requests, opt-out records, and sandbox call bookings through allow-listed tools. |
| Pilot Delivery | Owner record/rules; conditional product and prospect profile. | 2,200 | `prospect`, `work`, `business` → `work`, `prospect` | Approval verification, sandbox pilot/review submission, and status checks. |

The registry also names `single_prospect_memory`, `pipeline_summary`,
`pending_approvals`, `work_memory_open_items`, `approved_pilot_decision`, and
`delivery_order_state` in some recipes. **Current `runAgent()` does not add
these as dynamic context sections**, so they are absent unless assembled by a
future implementation. The Lead can call a `read_pipeline_summary` tool; that
tool result is not the same as injecting a `pipeline_summary` context section.
Similarly, memory scopes describe access permissions, not proof that memory
entries were loaded into the model context.

## Exclusions and protected data

All five agents exclude `api_keys_and_env`, `system_credentials`, and
`raw_other_prospect_private_notes`. Prospect-facing recipes also exclude other
prospect profiles and/or aggregate pipeline data; Lead excludes full raw email
archives; Pilot Delivery excludes marketing drafts; Research excludes the
owner approval queue. Exclusion rules apply to named context sources; they do
not sanitize arbitrary caller prompts.

Shared protected keys are `opt_outs`, `commitments`, `owner_rules`,
`product_prices`, and `approval_decisions`. Prospect opt-out/commitment memory
is added as a protected dynamic source when present and the recipe permits it.
The actual context assembled for each run is not currently committed as a
trace. See [`traces/`](../traces/) for sanitized outcome evidence; it is not a
context dump.

## Memory evidence and gaps

The store implements `prospect`, `work`, and `business` scopes with source,
timestamps, deduplication, lineage, forgetting, and protected opt-outs. Separate
`person` and `system` scopes required by the brief are missing. No weekly
memory export is included because no provenance-verified, privacy-safe
sales-week/replay snapshot was available. See [`memory/README.md`](../memory/README.md)
and [`docs/CLAIMS.md`](./CLAIMS.md).
