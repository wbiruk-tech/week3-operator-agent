# Northstar Operator Agent — TRP2 Week 3

> **Current status:** Stage 1 (Project Foundation) only. Registries, shared executor, policy engine, memory/persistence, workflow, local simulated market, and Friday SimHours integration are not implemented yet.

## Project Summary

A persistent, registry-driven multi-agent business Operator Agent for fictional owner **Alex Rivera** (**Northstar Operator**), built in TypeScript using Node's built-in `node:sqlite`, `zod`, and `dotenv`.

- **Product 1:** Halden Trail Delivery Harness (existing Week 2 repository at `C:\Users\wbiru\halden-trail-harness-implementation-candidate\halden-trail-harness`, untouched; classified honestly as a **development candidate, not a verified production service**).
- **Product 2:** Spec & Architecture Readiness Review (planned to be added purely via product registry JSON in Stage 2).
- **Wednesday Interim status:** Closed — **not passed** (previous status recorded `0/3` scenarios admitted and `can_submit: false`). Retained as historical context only.
- **LLM provider:** OpenRouter (configured via `.env`). Default mode is deterministic `mock` sandbox mode with no API key required.
- **Friday SimHours Market Week:** Not configured yet. Do not invent endpoints, tools, schemas, or auth headers before inspecting the live Friday contract.

## Commands (Windows PowerShell)

Use `npm.cmd` (not `npm`) if PowerShell execution policy blocks `npm.ps1`.

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd test
npm.cmd start
```

See [docs/ASSIGNMENT_REQUIREMENTS.md](docs/ASSIGNMENT_REQUIREMENTS.md) for the full requirements traceability matrix.
