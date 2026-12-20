# Repository Guidelines

## Project Overview

Together-code is a control plane for agents with two supreme goals: **progress management** (structured, centralized task tracking) and **remote management** (phone control). The final target is the complete product — never an MVP or narrowed throwaway scope (`.agents/memory/decisions.md`).

**Current state: M2 landed (daemon + OMP extension + agent skill); PWA not yet built.** Committed so far: governance/spec docs, aw-swe scope manifest + vendored rule catalog (`rules/`, Ruff pin), Go lint plugin (`.golangci.yml` + `.swe/plugins/go-lint/`), the Go daemon (`daemon/`, with tests), Supabase migrations + runner (`supabase/`), the TypeScript OMP extension (`omp-extension/`), the agent skill (`.agents/skills/together-code/`), and scoped-token mint tooling (`supabase/tools/mint-token/`). Mechanism spikes live as uncommitted verification artifacts under `artifacts/sprint-1/` (not product code). Everything below marked *planned* is target design from the spec, not implemented reality. Never describe planned components as existing.

## Architecture & Data Flow

Flow: Phone PWA (planned, M3) ↔ Supabase ↔ Go daemon (outside OMP, **implemented in M1**: Realtime + sparse PostgREST fallback) ↔ HTTP long-poll on `127.0.0.1` (**implemented in M1**) ↔ thin TypeScript OMP extension (**implemented in M2**) ↔ agent.

Key patterns (locked in `docs/problem-solution.md`):

- Supabase Postgres is the **sole source of truth for progress metadata** across all projects. DB holds plans/tasks state, questions/inbox, agent registry, events, and evidence *references* only — **never code, transcripts, or file bodies**. Evidence/handoff files stay local.
- The daemon (Go, one per workspace, detached) watches Supabase via self-implemented Realtime WebSocket protocol (no Supabase SDK); sparse PostgREST is fallback only.
- The extension inside OMP is a thin shim: `session_start` ensures/registers the daemon, `tc_*` tools proxy via localhost, and external messages enter the session through one path only: `pi.sendUserMessage(text, { attribution: "agent" })`.
- **The LLM never polls.** Waiting/polling belongs to processes (daemon→Supabase push, extension↔daemon localhost long-poll ~25s). `tc_ask` is a blocking tool.
- Routing is daemon-side by stable `workspace_id` (per folder+machine, local gitignored file); OMP `session_id` is ephemeral. Only the main session receives external messages.

## Key Directories

- `docs/` — permanent spec; read `docs/problem-solution.md` first.
- `.agents/memory/` — durable logs: `decisions.md` (append-only); `lessons-learned.md` per `skill://log-lesson` when created.
- `daemon/` (Go, implemented), `supabase/` (SQL migrations + runner + `tools/mint-token`, implemented), `omp-extension/` (TypeScript, implemented); planned: `web/` (TypeScript PWA).

## Development Commands

Daemon build/test commands exist (run from `daemon/`): `go test ./...`, `go vet ./...`, `gofmt -l .`, golangci-lint with committed `.golangci.yml` (pinned 1.64.8 under `.tmp/tools/`). Proven gates: `aw-swe plugin test .swe/plugins/go-lint` (exit 0, deterministic ×2), `aw-swe doctor` (exit 0 with pinned Ruff + wrong-Ruff env), `aw-swe check --protected-inputs` on ranges whose base is at/after the catalog commit `edcfef43` (per-task ranges verdict 0; older bases exit 2 forever). `omp-extension/package.json` pins `npm test` (unit + integration), `npm run typecheck`, and `npm run smoke` (tier-1 live smoke from real OMP sessions; exit 2 without credentials — never a pass). No Makefile/CI yet. Target commands once scaffolding lands:

```bash
go test ./... && go vet ./... && gofmt -l .
aw-swe plugin test <plugin-dir>                      # Go lint plugin, deterministic (run twice)
aw-swe check --changed <B> --head <H> --protected-inputs --json
aw-swe scope check --task <id> --scope-ref <approved-oid> --head <H> --json
aw-swe skills status                                 # installed skills drift check
```

`aw-swe --help` is the authority for exact spellings — never guess flags.

## Code Conventions & Common Patterns

- Go: stdlib-first, wrap errors with `%w`, propagate `context.Context`, no panics on daemon paths, structured logs that never leak secrets/tokens.
- Floors for all code: files ≤800 lines (never ≥1500), phase/sprint IDs banned from file names, identifiers and strings, no absolute or machine-specific paths.
- Async: push over poll outside localhost (Realtime primary, REST sparse with backoff); long-poll only on localhost.
- State: daemon owns queue/dedup/ack/heartbeat state; extension stays a stateless shim. No DI framework is chosen yet — follow the brief's named conventions, do not improvise one.
- TypeScript: extension tools must proxy through the daemon; agents never touch Supabase directly.

## Important Files

- `docs/problem-solution.md` — authoritative PROBLEM/UC/solution spec. Read before any design or implementation work.
- `.agents/memory/decisions.md` — append-only decision log (Decision / Alternatives / Reason / Consequences).
- `AGENTS.md` (this file) — worker briefs name this path; read it before implementing.
- `.golangci.yml` (committed lint config for the aw-swe Go plugin).

## Runtime/Tooling Preferences

- Go daemon: single static cross-platform binary, low idle RAM, no runtime deps.
- TypeScript mandatory for the OMP extension (OMP loads TS/JS) and the phone PWA (one codebase for phone + desktop browser).
- `aw-swe` binary (v1.0.2) for scope/receipt/check gates; Supabase for DB/Realtime/RLS. Go daemon speaks raw Realtime protocol + PostgREST — no Supabase SDK dependency.

## Testing & QA

Product tests exist under `daemon/` (unit + integration packages, incl. cross-component flow). Ongoing rule: meaningful tests only (observable behavior, would fail on regression), mirroring production structure under the test directory, fast unit tests separated from integration/e2e. Go lint runs through the custom aw-swe plugin wrapping `golangci-lint` (pinned version, committed `.golangci.yml`, normalized output); `aw-swe plugin test` must pass twice deterministically. Exit 2 from any aw-swe surface means *incomplete (not measured)* — never a pass, never hide it by dropping inputs. Machine verdict ≠ reviewer PASS ≠ checkpoint.

## Skills & Docs to Read

Read first: `docs/problem-solution.md`, then `.agents/memory/decisions.md`.

Skills by task (load the slice for the action in hand):

- Coordination/flow: `skill://agent-workflow` (+ `skill://agent-workflow/references/omp.md` before any dispatch), `skill://implement-atomic-task` (worker slice), `skill://manage-plans` (plans/sprints).
- aw-swe lanes: start at `skill://aw-swe-cli` (router) → `skill://aw-swe-scope`, `skill://aw-swe-check`, `skill://aw-swe-receipt`, `skill://aw-swe-plugin`, `skill://aw-swe-catalog`.
- Project skill: `.agents/skills/together-code/` — the agent workflow for `tc_*` tools; OMP auto-discovers it from the workspace and loads it on demand.
- Logging: `skill://log-decision`, `skill://log-lesson`, `skill://log-review` when a decision, bug lesson, or flow friction occurs.
- Global floors: every file under `~/.agents/rules/` — this file takes precedence on style details, but the floors (file budget, phase-agnostic naming, portability) cannot be waived.
