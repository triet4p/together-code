# Repository Guidelines

## Project Overview

Together-code is a control plane for agents with two supreme goals: **progress management** (structured, centralized task tracking) and **remote management** (phone control). The final target is the complete product — never an MVP or narrowed throwaway scope (`.agents/memory/decisions.md`).

**Current state: M3 implemented and tier-1 proven on the owner's Android phone — installed PWA over the hosted Vercel origin, hosted `push-sender` ACTIVE, full live phone matrix passed with teardown absence proven (see the re-close-out section in `artifacts/sprint-4/evidence/T12.md`; the M3 exit decision record is Main-owned). iOS unmeasured.** Committed so far: governance/spec docs, aw-swe scope manifest + vendored rule catalog (`rules/`, Ruff pin), Go lint plugin (`.golangci.yml` + `.swe/plugins/go-lint/`), the Go daemon (`daemon/`, with tests), Supabase migrations + runner (`supabase/`, incl. owner-authZ 0004/0005 and push 0006/0007), the TypeScript OMP extension (`omp-extension/`), the agent skill (`.agents/skills/together-code/`), scoped-token mint tooling (`supabase/tools/mint-token/`), the installable TypeScript PWA (`web/`: sign-in, workspace/health, progress board, ask-answer, inbox send, Realtime freshness, push opt-in), the `push-sender` Edge Function (`supabase/functions/push-sender/`), and the live phone-smoke harness (`web/test/smoke/`). **Carried limitations:** iOS device observation (no device available), TUI/composer path (live sessions ran over OMP RPC), and Unix/macOS runtime (Windows host) remain unmeasured — see the re-close-out section in `artifacts/sprint-4/evidence/T12.md`. Mechanism spikes and per-task probe scripts live as uncommitted verification artifacts under `artifacts/` (not product code).

## Architecture & Data Flow

Flow: Phone PWA (`web/`, **implemented in M3**: Supabase Auth owner session + RLS member reads/RPC writes + Realtime invalidation refetch) ↔ Supabase Postgres/Auth/Realtime ↔ Go daemon (outside OMP, **implemented in M1**: Realtime + sparse PostgREST fallback) ↔ HTTP long-poll on `127.0.0.1` (**implemented in M1**) ↔ thin TypeScript OMP extension (**implemented in M2**) ↔ agent. Push branch: pending-question insert → pg_net trigger (minimal ids + Vault webhook secret) → `push-sender` Edge Function (membership re-check under service role, count-only payload) → browser push service → installed PWA. The Edge Function is **hosted-deployed (ACTIVE) on the Supabase project**; the daemon path is unchanged by push.

Key patterns (locked in `docs/problem-solution.md`):

- Supabase Postgres is the **sole source of truth for progress metadata** across all projects. DB holds plans/tasks state, questions/inbox, agent registry, events, and evidence *references* only — **never code, transcripts, or file bodies**. Evidence/handoff files stay local.
- The daemon (Go, one per workspace, detached) watches Supabase via self-implemented Realtime WebSocket protocol (no Supabase SDK); sparse PostgREST is fallback only.
- The extension inside OMP is a thin shim: `session_start` ensures/registers the daemon, `tc_*` tools proxy via localhost, and external messages enter the session through one path only: `pi.sendUserMessage(text, { attribution: "agent" })`.
- **The LLM never polls.** Waiting/polling belongs to processes (daemon→Supabase push, extension↔daemon localhost long-poll ~25s). `tc_ask` is a blocking tool.
- Routing is daemon-side by stable `workspace_id` (per folder+machine, local gitignored file); OMP `session_id` is ephemeral. Only the main session receives external messages.

## Key Directories

- `docs/` — permanent spec; read `docs/problem-solution.md` first.
- `.agents/memory/` — durable logs: `decisions.md` (append-only); `lessons-learned.md` per `skill://log-lesson` when created.
- `daemon/` (Go, implemented), `supabase/` (SQL migrations + runner + `tools/mint-token` + `functions/push-sender`, implemented and hosted-deployed ACTIVE), `omp-extension/` (TypeScript, implemented), `web/` (TypeScript PWA, implemented; hosted on Vercel by the owner — this repo's `web/` is the source, production origin `https://together-code.vercel.app`) with the live smoke harness in `web/test/smoke/` (separate from fast tests).

## Development Commands

Daemon build/test commands exist (run from `daemon/`): `go test ./...`, `go vet ./...`, `gofmt -l .`, golangci-lint with committed `.golangci.yml` (pinned 1.64.8 under `.tmp/tools/`). Proven gates: `aw-swe plugin test .swe/plugins/go-lint` (exit 0, deterministic ×2), `aw-swe doctor` (exit 0 with pinned Ruff + wrong-Ruff env), `aw-swe check --protected-inputs` on ranges whose base is at/after the catalog commit `edcfef43` (per-task ranges verdict 0; older bases exit 2 forever). `omp-extension/package.json` pins `npm test` (unit + integration), `npm run typecheck`, and `npm run smoke` (tier-1 live smoke from real OMP sessions; exit 2 without credentials — never a pass). `web/package.json` pins `npm test` (Vitest tier-3), `npm run typecheck`, `npm run build`, and the separate live-gate `smoke:up` / `smoke:check` / `smoke:drive` / `smoke:down` scripts (need a deployed `SMOKE_APP_URL` + phone; never part of `npm test`). Supabase: migrations via `supabase/apply_migrations.py`; the sender deploys with `supabase functions deploy push-sender --no-verify-jwt` (redeploy needs an owner `sbp_` token; currently deployed ACTIVE — see `web/README.md`). No Makefile/CI yet.

```bash
go test ./... && go vet ./... && gofmt -l .
aw-swe plugin test <plugin-dir>                      # Go lint plugin, deterministic (run twice)
aw-swe check --changed <B> --head <H> --protected-inputs --json
aw-swe scope check --task <id> --scope-ref <approved-oid> --head <H> --json
aw-swe skills status                                 # installed skills drift check
# web/ (from web/): npm test / npm run typecheck / npm run build (tier-3);
# live phone gate (separate): npm run smoke:up | smoke:check | smoke:drive | smoke:down
```

`aw-swe --help` is the authority for exact spellings — never guess flags.

## Code Conventions & Common Patterns

- Go: stdlib-first, wrap errors with `%w`, propagate `context.Context`, no panics on daemon paths, structured logs that never leak secrets/tokens.
- Floors for all code: files ≤800 lines (never ≥1500), phase/sprint IDs banned from file names, identifiers and strings, no absolute or machine-specific paths.
- Async: push over poll outside localhost (Realtime primary, REST sparse with backoff); long-poll only on localhost.
- State: daemon owns queue/dedup/ack/heartbeat state; extension stays a stateless shim. No DI framework is chosen yet — follow the brief's named conventions, do not improvise one.
- TypeScript: extension tools must proxy through the daemon; agents never touch Supabase directly. The web PWA is the only browser Supabase client and carries public config (`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_VAPID_PUBLIC_KEY`) plus the owner's own Auth session — daemon credentials, service-role keys and VAPID private keys never ship to the phone; phone writes go through the guarded owner RPCs only (no raw task/question/inbox table writes).

## Important Files

- `docs/problem-solution.md` — authoritative PROBLEM/UC/solution spec. Read before any design or implementation work.
- `.agents/memory/decisions.md` — append-only decision log (Decision / Alternatives / Reason / Consequences).
- `AGENTS.md` (this file) — worker briefs name this path; read it before implementing.
- `.golangci.yml` (committed lint config for the aw-swe Go plugin).
- `web/README.md` — PWA setup, config, provisioning, hosting/limitations, focused checks and smoke instructions.
- `artifacts/sprint-4/evidence/T12.md` — M3 close-out reconciliation; its re-close-out section maps M3.1–M3.8 to the tier-1 evidence and proposed exit verdict.

## Runtime/Tooling Preferences

- Go daemon: single static cross-platform binary, low idle RAM, no runtime deps.
- TypeScript mandatory for the OMP extension (OMP loads TS/JS) and the phone PWA (one codebase for phone + desktop browser).
- `aw-swe` binary (v1.0.2) for scope/receipt/check gates; Supabase for DB/Realtime/RLS. Go daemon speaks raw Realtime protocol + PostgREST — no Supabase SDK dependency.

## Testing & QA

Product tests exist under `daemon/` (unit + integration packages, incl. cross-component flow) and `web/` (Vitest tier-3 store/view/session/realtime tests). Live gates stay separate: `omp-extension` `npm run smoke` and `web` `smoke:*` need real credentials/a deployed app and a phone — exit 2/unavailable there is *not measured*, never a pass, and desktop-browser evidence never substitutes for installed-phone proof. Ongoing rule: meaningful tests only (observable behavior, would fail on regression), mirroring production structure under the test directory, fast unit tests separated from integration/e2e. Go lint runs through the custom aw-swe plugin wrapping `golangci-lint` (pinned version, committed `.golangci.yml`, normalized output); `aw-swe plugin test` must pass twice deterministically. Exit 2 from any aw-swe surface means *incomplete (not measured)* — never a pass, never hide it by dropping inputs. Machine verdict ≠ reviewer PASS ≠ checkpoint.

## Skills & Docs to Read

Read first: `docs/problem-solution.md`, then `.agents/memory/decisions.md`.

Skills by task (load the slice for the action in hand):

- Coordination/flow: `skill://agent-workflow` (+ `skill://agent-workflow/references/omp.md` before any dispatch), `skill://implement-atomic-task` (worker slice), `skill://manage-plans` (plans/sprints).
- aw-swe lanes: start at `skill://aw-swe-cli` (router) → `skill://aw-swe-scope`, `skill://aw-swe-check`, `skill://aw-swe-receipt`, `skill://aw-swe-plugin`, `skill://aw-swe-catalog`.
- Project skill: `.agents/skills/together-code/` — the agent workflow for `tc_*` tools; OMP auto-discovers it from the workspace and loads it on demand.
- Logging: `skill://log-decision`, `skill://log-lesson`, `skill://log-review` when a decision, bug lesson, or flow friction occurs.
- Global floors: every file under `~/.agents/rules/` — this file takes precedence on style details, but the floors (file budget, phase-agnostic naming, portability) cannot be waived.
