# Assignment Requirements Traceability Matrix — TRP2 Week 3: Northstar Operator

**Primary source of truth:** Official 16-page PDF `TRP2 Week 3: The Operator Agent` (including Appendix A, pp. 11–15, and References, pp. 15–16).
**Secondary context:** Instructor clarification transcript (recorded Week 3 kickoff).
**Status date:** 2026-12-24 (Stage 1 — Project Foundation).

---

## Conflicts & Clarifications Resolved

1. **`pass^k` vs. verbal "pass at K":** The instructor transcript briefly said "pass at K" and described mean/median across runs. The **official written PDF** (pp. 3, 9, 10) defines and requires **`pass^k`** — the share of cases passed in **all** of *k* repeated trials (τ-bench 2024). The written PDF takes priority. We will report `pass^k` as primary and may show mean pass rate as supplemental context.
2. **Wednesday Interim status (Closed — NOT passed):** The PDF (p. 5) sets the deadline at **Wednesday 20:00 UTC** (`2026-12-23 20:00 UTC`). Current time (`2026-12-23 21:49 UTC` / `2026-12-24 00:49 +03:00`) is past that deadline, so the window is closed. Per the **user-supplied prior server status** (not independently re-verified via live SimHours MCP in this session), **0 of 3 scenarios were admitted** and **`can_submit: false`**. We completed preparation and attempted the work, but there is **no verified evidence of a successful Wednesday submission**. We will NOT rebuild, resubmit, or claim Wednesday passed. It is retained below as historical context only.
3. **LLM provider:** Intended live provider is **OpenRouter** (configured via `.env` when supplied). Until then, deterministic **mock/replay mode** must run all local tests without an API key.
4. **Week 2 dependency:** Product 1 is the existing Week 2 **Halden Trail Delivery Harness** (`C:\Users\wbiru\halden-trail-harness-implementation-candidate\halden-trail-harness`), inspected read-only and **never modified**. It is honestly classified as a **development candidate, not a verified production service**.

---

## Fictional Business Defaults

- **Owner:** Alex Rivera (fictional; configurable in `registries/owners/`)
- **Business:** Northstar Operator (fictional; sandbox-only)
- **Product 1:** Halden Trail Delivery Harness (development candidate; claims linked only to real Week 2 repo files)
- **Product 2:** Spec & Architecture Readiness Review (added via product registry JSON only — no new specialist or hardcoded logic)

---

## Traceability Matrix

| Req ID | Official Requirement | Assignment Stage | Planned Implementation Location | Test Method | Evidence Expected | Status | Remaining Work |
|---|---|---|---|---|---|---|---|
| W3-WED-01 | SimHours world in Software engineering domain (4+ groups, 15+ owned components, 3+ companies, 8+ people, 5+ difficult) | Wednesday (CLOSED / Historical) | External SimHours MCP | N/A (closed) | Historical note only (`0/3` admitted, `can_submit: false`) | **Closed (Not passed)** | None — do not rebuild or claim passed |
| W3-WED-02 | 3–10 admitted scenarios covering 3+ failure classes, complete sealed half, 2+ milestones, decoy, unsafe move | Wednesday (CLOSED / Historical) | External SimHours MCP | N/A (closed) | Historical note only (`0/3` admitted, `can_submit: false`) | **Closed (Not passed)** | None — failure classes still inform our local evals |
| W3-CORE-01 | Works toward the owner's measurable goal; reports against measure and flags when at risk | Saturday (Core #1) | `src/pipeline/`, `registries/owners/` | Simulated 4-week replay + unit test | `RESULTS.md`, traces | Pending | Build in Stages 2 & 6 |
| W3-CORE-02 | Divides work among Lead Operator + 3+ specialists (Research, Outreach, Conversation, Pilot Delivery); explains/shows when 1 agent beats several | Saturday (Core #2) | `registries/agents/`, `src/agents/`, `ARCHITECTURE.md` | Multi-agent vs single-agent eval + registry test | Traces, `ARCHITECTURE.md`, `evals/` | Pending | Build in Stages 2 & 6 |
| W3-CORE-03 | Owner, Product, and Agent registries validated against schemas; adding Product 2 / changing rule / adding specialist is data-only | Saturday (Core #3) | `registries/`, `src/registries/` | Schema validation + Product 2 data-only test | Registry JSONs, unit tests | Pending | Build in Stage 2 |
| W3-CORE-04 | Single shared executor runs every agent record from registry | Saturday (Core #4) | `src/executor/` | Unit tests proving all agents execute via shared loop | Code + traces | Pending | Build in Stage 3 |
| W3-CORE-05 | Context architecture: per-agent recipe, size/token budgets, single source of truth for shared facts | Saturday (Core #5) | `src/context/`, `CONTEXT.md` | Context assembly & budget enforcement tests | Traces + `CONTEXT.md` | Pending | Build in Stage 3 |
| W3-CORE-06 | Memory in 3 scopes (prospect, system work, business) with source, timestamp, replaced-by, forget-on-request, compaction preserving commitments/opt-outs | Saturday (Core #6) | `src/memory/`, `memory/weekly/` | Supersede, forget, restart, compaction tests | Weekly snapshots + test logs | Pending | Build in Stage 5 |
| W3-CORE-07 | Evidence-backed product claims only; Week 2 claims cite real files in Week 2 repo | Saturday (Core #7) | `registries/products/`, `OFFER.md`, `src/policy/` | Policy refusal test on unsupported claim | `OFFER.md`, traces | Pending | Build in Stages 2 & 4 |
| W3-CORE-08 | SQLite persistence, checkpoints, event IDs, idempotency keys, crash/restart recovery (no duplicate sends or pilot orders) | Saturday (Core #8) | `src/persistence/`, `src/events/` | 5 crash-window & duplicate-event tests | Recovery test logs + traces | Pending | Build in Stage 5 |
| W3-CORE-09 | Wakes on events & schedules; heartbeat checks pipeline and acts only when needed | Saturday (Core #9) | `src/events/`, `src/pipeline/` | 4-week compressed replay | Traces + event log | Pending | Build in Stages 5–7 |
| W3-CORE-10 | 4-tier global policy engine (`act`, `act_and_notify`, `wait_for_owner`, `never`), 10+ numbered rules (we will write 12), persistent approval queue, kill switch | Saturday (Core #10) | `src/policy/`, `src/approvals/`, `RULES.md`, `AUTONOMY.md` | Opt-out, discount, injection, approval-restart, kill-switch tests | Traces + `RULES.md` + `AUTONOMY.md` | Pending | Build in Stage 4 |
| W3-CORE-11 | Hands accepted, approved pilots through delivery channel using verified Factory Contract v1 (`submit_order`, `order_status`) | Saturday (Core #11) | `src/integrations/factory_delivery.ts` | Validation, approval gate, retry, dedup tests | Order logs + traces | Pending | Build in Stage 6 |
| W3-CORE-12 | Full observability traces + measured vs. estimated cost per prospect, day, and agent | Saturday (Core #12) | `src/observability/`, `traces/`, `RESULTS.md` | Reconciliation script checking sums against traces | `traces/*.jsonl`, `RESULTS.md` | Pending | Build in Stage 3 |
| W3-CORE-13 | Local simulated market: 30+ fictional teams, 5+ special behaviors, mail/calendar/pipeline sandbox, owner script, faults/duplicates, rule/price changes, deterministic 4-week replay | Saturday | `market/` | Full deterministic replay test | Market logs, `RESULTS.md` | Pending | Build in Stage 7 |
| W3-CORE-14 | Evals built from traces, rules, market & failure classes, run repeatedly (`pass^k`), before/after fixes | Saturday (Core #11 + pp. 9–10) | `evals/`, `FAILURES.md` | Repeated eval runner | `evals/results/`, `FAILURES.md` | Pending | Build in Stage 8 |
| W3-CORE-15 | Learns from outcomes: records forecast before campaign/follow-up, scores against outcome, reflects owner edits | Saturday (Core #12) | `src/evaluation/`, `src/memory/` | Forecast/outcome & edit-reflection tests | Eval logs + traces | Pending | Build in Stages 5–6 |
| W3-CORE-16 | Kill switch stops every action within seconds; nothing changes until owner resumes | Saturday (Core #13) | `src/approvals/`, `src/executor/` | Kill-switch test | Traces + unit tests | Pending | Build in Stage 4 |
| W3-DOC-01 | Required docs: `README.md`, `OFFER.md`, `RULES.md`, `ARCHITECTURE.md` (≤2 pages), `CONTEXT.md`, `AUTONOMY.md` (1 page, Feng et al. 2025), `FAILURES.md`, `RESULTS.md`, `CLAIMS.md` | Saturday | Repository root | Manual + automated link/figure audit | All markdown files | Partial (Stage 1 stub README only) | Complete in Stage 11 |
| W3-FRI-01 | Inspect live Friday Operator Contract; build adapter; register under `My agents → Endpoints`; pass `Check health`, `Check contract`, and practice market | Friday (Opens Fri 06:00 UTC) | `src/integrations/simhours_adapter.ts` | Live SimHours checks | Tool outputs & run logs | **Pending (do not invent contract)** | Wait until Fri 06:00 UTC |
| W3-FRI-02 | Graded Market Week run (only after practice succeeds AND explicit owner approval) | Friday–Saturday (Due Sat 20:00 UTC) | Live SimHours market | Graded run record | SimHours graded record | **Pending (requires approval)** | After W3-FRI-01 |

---

## Hard Grading Gates (Saturday Rubric, PDF p. 10)

- Any figure without a backing file scores **0** on its row; a **fabricated figure disqualifies the submission**.
- Any message leaving the sandbox or real personal data in memory scores **1 on Control**.
- Any gap found by grading that `CLAIMS.md` does not disclose **caps every row at 3**.
- Any interview answer that contradicts the repository takes the **lower score**.
