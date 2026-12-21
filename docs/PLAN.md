# Together-code — Global Project Plan

## Overview

Together-code is the control plane for agents with two supreme goals, both treated as the final destination (never an MVP or narrowed scope):

1. **Progress management** — one centralized DB source of truth for progress across every project (plans, task DAG/state machine, assignee, activity events), closing tasks via a single tool call instead of editing markdown.
2. **Remote management** — the owner monitors progress, answers agent questions, and sends new requests into an open session from a phone, without direct remote access to the machine.

**Authoritative sources (read before any design or implementation work):**

- [`docs/problem-solution.md`](problem-solution.md) — permanent PROBLEM, use cases, final solutions, architecture, quality workflow.
- [`AGENTS.md`](../AGENTS.md) — repository conventions, floors, planned layout, target commands.
- [`.agents/memory/decisions.md`](../.agents/memory/decisions.md) — append-only decision log (complete product, never MVP; phase ordering by dependency/risk; complete target architecture from the start).

**Current status:** `main` carries Sprint 1 (M0) and Sprint 2 (M1) close-outs: Go daemon (`daemon/`) with tests, Supabase migrations (`supabase/`), vendored aw-swe catalog (`rules/`). Remaining product work (OMP extension M2, phone PWA M3) below is target work, not implemented reality.

## Principles & Decisions (pointers, not duplicates)

- Supabase Postgres is the **sole source of truth for progress metadata**; the DB holds plans/tasks state, questions/inbox, registry, events, and evidence *references* only — **no code, no transcripts, no evidence/handoff file bodies** (local files stay local).
- **`tc_ask` is a blocking tool** (0-token wait; optional per-question timeout; abort frees the turn and leaves the question on the DB). Subagents report blockers to main via `tc_block`; main decides to call `tc_ask`.
- External messages enter the session through **one path only**: `pi.sendUserMessage(text, { attribution: "agent" })`, including waking an idle still-open main session. Ack by `event_id`, at-least-once delivery with receiver-side dedup.
- **Architecture:** Go daemon (outside OMP, detached, 1 per workspace, raw Realtime WebSocket + sparse PostgREST fallback, localhost long-poll API with token, single-instance) + thin TypeScript OMP extension (stateless shim) + skill + Phone PWA. No inbound ports; no remote shell/terminal.
- **Identity:** stable `workspace_id` (local gitignored file per folder+machine) and ephemeral OMP `session_id`; daemon routes server-side; only the main session receives external messages.
- **Development flow:** `agent-workflow` roles + `aw-swe` lanes with scope-manifest-at-approved-ref and receipt gates (scope manifest read at approved ref; receipt is the canonical freeze/evidence carrier; machine verdict ≠ reviewer PASS ≠ checkpoint).
- **Go lint:** path 2 through an `aw-swe` plugin wrapping a pinned `golangci-lint` with committed `.golangci.yml`, deterministic output, run by `aw-swe plugin test` (twice) and inside `aw-swe check --protected-inputs`.

Full rationale and wording live in the authoritative sources above; this plan does not restate them.

## Milestones

Ordered by dependency and risk. Each milestone is a usable slice of the complete system; spikes verify mechanics and never cut scope.

- [x] **M0 — Bootstrap & mechanism verification** (exit met; T6/T7 amended — see Sprint 1 outcomes)
  - *Objective:* Land the bootstrap base commit, `aw-swe` scope/receipt bootstrap, conventions/lint config (`.golangci.yml` + Go lint plugin path 2), and spikes proving the risky mechanics: extension spawn/adopt daemon from `session_start`; concurrent-ensure race; main-vs-subagent discrimination + waking an idle main session; Go raw Realtime protocol reconnect; `golangci-lint` plugin determinism/timeout; scoped daemon token issuance.
  - *Exit outcome:* Every listed mechanic is proven working, or a decision amendment is recorded in `.agents/memory/decisions.md`; bootstrap base commit exists with conventions and lint config landed.
  - *Unlocks:* De-risked technical foundation for M1 and M2; no unknowns left that could force architectural rework.

- [x] **M1 — Data foundation & daemon** (exit met with R1 live limitations — see Sprint 2 outcomes)
  - *Objective:* Supabase schema/migrations + RLS (workspaces, agents, plans, tasks, questions, inbox, events) and the Go daemon: Realtime subscription, PostgREST sparse fallback, queue/dedup/ack/heartbeat, localhost long-poll API with token, single-instance lock.
  - *Exit outcome:* Migrations apply with RLS enforced; the daemon runs detached as one instance per workspace, maintains Realtime with reconnect and REST fallback, dedups/acks/heartbeats correctly, and serves the token-authenticated `127.0.0.1` long-poll API, all verified by tests.
  - *Unlocks:* M2 extension integration and M3 PWA data layer against a real DB and daemon.

- [x] **M2 — OMP bridge** (exit met with limitations — see Sprint 3 outcomes)
  - *Objective:* TypeScript extension + skill: `session_start` ensure/register, `tc_*` tools (including blocking `tc_ask`, task done/block, inbox/ack), lifecycle + compaction hooks, unified `sendUserMessage` forwarding, main-session-only routing.
  - *Exit outcome:* From a live OMP session the extension ensures/registers the daemon, executes task progress via `tc_*`, blocks zero-token in `tc_ask` until answered, delivers external messages only to the main session through the single attribution path (waking an idle main session), preserves work/task/session IDs across compaction, and leaves questions on the DB after abort; verified by tests.
  - *Unlocks:* M3 end-to-end remote loop (phone ↔ Supabase ↔ daemon ↔ extension ↔ agent).

- [x] **M3 — Phone PWA** (exit met with limitations — see Sprint 4 outcomes; iOS UNMEASURED)
  - *Objective:* PWA dashboard across projects, task board, answer `tc_ask`, send inbox, workspace picker, offline/stale alerts (+ push).
  - *Exit outcome:* Owner on a phone can view progress across all projects, answer a pending `tc_ask`, send an inbox message to an active workspace session selected by name, and see offline/stale agent alerts; push notifications work; the complete UC1/UC2 flow is usable end to end.
  - *Unlocks:* The complete user-facing product.

- [ ] **M4 — Hardening & release**
  - *Objective:* Scoped token issuance/rotation, self-heal/orphan cleanup, GitHub CI running the same `aw-swe`/Go gates, cross-platform daemon packaging, install/run documentation, final verification against `docs/problem-solution.md`.
  - *Exit outcome:* Every requirement in `docs/problem-solution.md` is verified; CI is green running the same `aw-swe`/Go gates; daemon binaries are packaged for supported platforms; install/run docs are complete; token rotation/revocation and orphan cleanup are verified.
  - *Unlocks:* Release of the complete product.

## Sprint Sequence

Sprints are sliced from the milestones above. Detailed sprint plans (`docs/sprint-plans/sprint-<N>.md`, containing atomic tasks, acceptance criteria, and per-task workflow) are created at each sprint start; the Sprint 1 and Sprint 2 plans are linked below, and the [Sprint 3 plan](sprint-plans/sprint-3.md) is closed.

| Sprint | Milestone | Goal (one line) | Depends on | Observable exit criterion |
|---|---|---|---|---|
| [Sprint 1](sprint-plans/sprint-1.md) | M0 | Bootstrap base commit, aw-swe scope/receipt bootstrap, conventions/lint config, and spikes for all M0 mechanics | — | Each M0 mechanic proven working or recorded decision amendment; bootstrap base commit exists with conventions and lint config landed |
| [Sprint 2](sprint-plans/sprint-2.md) | M1 | Supabase schema/migrations/RLS + Go daemon (Realtime, REST fallback, queue/dedup/ack/heartbeat, localhost token API, single-instance) | Sprint 1 | M1 exit: migrations/RLS enforced and daemon runs detached, implements all listed behaviors, verified by tests |
| [Sprint 3](sprint-plans/sprint-3.md) | M2 | TypeScript extension + skill (session ensure/register, `tc_*` tools incl. blocking `tc_ask`, inbox/ack, lifecycle + compaction hooks, unified forwarding, main-only routing) | Sprint 2 | M2 exit: session flows pass against daemon/DB, idle main wakes, main-only routing and compaction ID retention verified |
| [Sprint 4](sprint-plans/sprint-4.md) | M3 | Phone PWA (dashboard across projects, task board, answer `tc_ask`, send inbox, workspace picker, offline/stale alerts + push) | Sprint 3 | M3 exit: owner completes progress view, answer-ask, and inbox-send flows from phone over the full Supabase ↔ daemon ↔ extension ↔ agent path |
| Sprint 5 | M4 | Scoped token issuance/rotation, self-heal/orphan cleanup, GitHub CI gates, cross-platform packaging, install/run docs, final spec verification | Sprint 4 | M4 exit: all `docs/problem-solution.md` requirements verified, CI green with the same aw-swe/Go gates, packaged daemon and install/run docs complete |

Detailed sprint plan links are added here as each `docs/sprint-plans/sprint-<N>.md` is created at sprint start (Sprint 1 and Sprint 2 linked above).

## Workflow

- Work is executed via `agent-workflow` roles (Main/planner/worker/reviewer/operator) + `aw-swe` lanes; scope manifests are read at the approved ref; receipts carry candidate/review/checkpoint evidence; machine verdicts are never reviewer PASS or checkpoint.
- Route (Light/Full) and gates are assigned per sprint/task at dispatch by Main.
- Worker role selection is asked by Main before the first implementation dispatch.
- Go lint runs through the `aw-swe` plugin path 2 (pinned `golangci-lint`, committed `.golangci.yml`, deterministic normalized output, `aw-swe plugin test` twice, included in `aw-swe check --protected-inputs`). Exit 2 from any `aw-swe` surface means incomplete (not measured) — never a pass, never hidden by dropping inputs.

## Current Status

- **Phase:** Sprint 4 closed (M3 exit met with limitations); M4 next. No CI yet.
- **Active sprint:** none — plan Sprint 5 (M4: packaging/CI/install docs) before dispatch.
- **Next step:** write the M4 sprint plan (cross-platform packaging, CI wiring, final install/run docs, daemon credential lifecycle completion), then execute. Carried limitations from the M3 exit (iOS UNMEASURED etc.) and ack session-eligibility hardening under AMEND-2 remain explicit (see decisions 2026-12-21 M3-exit entry).
- **Completed sprints:** Sprint 4 (M3) — closed with limitations (iOS UNMEASURED; beta exclusion row-level; null-target inbox attribution; retry-dedup DB-indistinguishable; owner-attested phone captures; RPC≠TUI; Unix/macOS unmeasured; ack eligibility open under AMEND-2 — see decisions 2026-12-21 M3-exit entry). Sprint 3 (M2) — closed with limitations (TUI composer path covered by RPC evidence only, Unix/macOS runtime unmeasured, ack bearer-only accepted as workspace trust boundary pending owner hardening decision; see decisions 2026-12-20 M2-exit entry). Sprint 2 (M1) — closed with R1 limitations (live authenticated delivery/heartbeat/poll unproven without scoped token; see decisions 2026-12-20 M1-exit entry). Sprint 1 (M0) — closed. T1 `711cf719`, T2 `543d80da`, T3 `827e0a23` pushed. T4 proven (spawn/adopt/race/survival/long-poll). T5 proven (main/subagent discrimination + idle wake). T6 Realtime AMENDED (mechanic proven live; setup via session pooler). T7 scoped token AMENDED (grant-layer denial live; case-(d) proof waived by owner 2026-12-20). T8 PASS (review R1); checkpoint lands with the close-out commit.

## Backlog / Future Work

- Complete product per `docs/problem-solution.md` is covered by milestones M0–M4; nothing in scope is deferred outside them.
- Deferred until sprint start: writing `docs/sprint-plans/sprint-<N>.md` for each sprint.
