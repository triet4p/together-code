# Integrated phone-to-agent smoke — runbook and acceptance matrix

Repeatable live gate for the three core phone flows (progress, ask,
inbox) plus the network-interruption case, run on an **installed phone
PWA** against the real Supabase project with real daemon processes and
real agent sessions. This harness is deliberately separate from the fast
test suite: `npm test` never runs it (vitest only includes `src/**/*.test.ts`,
and the app typecheck only includes `src/`).

> **Tier gate.** A row passes only at the tier named in the matrix.
> Desktop-browser runs are tier-2 fallback evidence; component tests are
> tier-3. If a required phone, credential, or device assertion has only
> lower-tier proof, the row is **BLOCKED** — never PASS through a double.
> Missing device / missing deployed URL / missing scoped credentials
> yields incomplete, not a pass. OMP RPC observation is recorded as RPC,
> never as TUI/composer proof.

## Harness files

| File | Role |
|---|---|
| `fixture-up.ts` | Provisions one isolated run: fixture users, two workspaces + memberships, baseline metadata seeds, scoped daemon credentials (mint tool), two real daemons, main-session registration + heartbeat readback. Writes the run manifest. |
| `fixture-down.ts` | Deletes exactly the manifest's ids (daemons pid-verified, then subscriptions/memberships/workspaces/users), verifies run-scoped absence and pre-existing-data guard counts. |
| `check.ts` | Redacted readbacks by stable key (question id, inbox dedup key, task id, agent heartbeat), with optional poll-until-state; echoes `SMOKE_APP_URL` (warns when unset). |
| `drive.ts` | Real `omp --mode rpc` session driver (observe/ask/inbox modes) producing the correlated RPC + daemon trace summaries the matrix cites. |
| `coordinate.ts` | Poll-with-timeout readbacks by question/dedup/task/agent + daemon trace capture (`daemonTraceSince`, consumed by `drive.ts`). |
| `daemon.ts` | Mint-tool invocation, daemon build/spawn/health, loopback register/heartbeat, pid-verified stop. |
| `rpc.ts` | `omp --mode rpc` observation wrapper (spawn, prompt, get_state, abort, redacted JSONL traces). |
| `rest.ts` / `seed.ts` / `manifest.ts` / `env.ts` | Setup-channel REST, metadata-only seeds, run manifest, gitignored-env loading. |

Commands (from `web/`):

```bash
npm run smoke:up                        # provision + spawn daemons; prints run id
npm run smoke:check -- --run <id> --agent <agent_id>
npm run smoke:drive -- --run <id> --mode observe          # real RPC session plumbing check
npm run smoke:drive -- --run <id> --mode ask              # F3: holds tc_ask open; answer on phone meanwhile
npm run smoke:drive -- --run <id> --mode inbox --dedup <key>  # F4: idle session; watch dedup to acked
npm run smoke:down -- --run <id> --dry-run   # preview teardown
npm run smoke:down -- --run <id>        # teardown + absence proof
```

`smoke:drive` spawns a real `omp --mode rpc` session in the fixture
workspace (extension from this repo, fixture daemon adopted, run-owned
credential store), writes the redacted RPC trace to
`.tmp/smoke/<run_id>/rpc-drive-<workspace>.jsonl`, and prints a redacted
JSON summary correlating RPC frames with the daemon log slice captured
over the same window (registration, question/inbox markers, wake/ack).
`--prompt <text>` overrides the observe-mode initial prompt (custom agent instructions).
Modes: `observe` (initial-prompt + `tc_workspace_get` plumbing),
`ask` (sends the `tc_ask` instruction, polls DB for the pending
question, stays open while the phone answer lands, then observes the
same-turn result), `inbox` (session idle, polls the given dedup key to
acked). Keep the `ask`/`inbox` drive process running in its terminal
while performing the phone steps.

The run manifest lives at `.tmp/smoke/<run_id>/manifest.json`
(gitignored). It is the only place the fixture passwords exist — read
the phone-owner password there; never print or photograph it.

## Prerequisites

1. **Deployed app URL.** `SMOKE_APP_URL` set to the trusted-HTTPS
   production/preview origin (root-directory `web/` deploy; the three
   public env vars `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`,
   `VITE_VAPID_PUBLIC_KEY`). See "Web Push notifications" / hosting
   notes in `../README.md`. Record the URL and deploy id in the run
   notes (evidence keeps the host only, no credentials).
2. **Phone install.** Follow "Option A — hosted production build" in
   `../README.md` on the real device (Chrome/Android or
   Safari/iOS Home Screen). Plain HTTP over LAN is not install proof.
3. **Operator machine state.** This checkout with `web/` deps installed,
   the gitignored operator files present (`supabase.env` at repo root,
   signing key under `.tmp/`), and a Go toolchain (repo-local
   `.tmp/tools/go/bin/go.exe` is used when present, else `go` on PATH;
   a prebuilt `.tmp/bin/tc-daemon` is the fallback). `fixture-up`
   builds the daemon fresh when Go is available.
4. **Push sender state (for the association note only).** The sender
   deploy state from the push work is documented in `../README.md`
   ("Web Push notifications"); this smoke does not claim push delivery.

## Actor table

| Step kind | Actor | Channel |
|---|---|---|
| Provision users/memberships/workspaces, seed baseline metadata, mint scoped credentials, spawn daemons | Fixture admin (this harness) | Auth Admin API + setup REST + mint tool |
| Sign in, pick workspace, read board/agents, answer a question, send inbox message, toggle phone network | Phone owner (fixture user) | Installed PWA on the real phone |
| Task progress transition; start `tc_ask`; receive + ack inbox | Real agent session(s) | Live `tc_*` tools via daemon/extension |
| Concurrent liveness during inbox flow | Real subagent session | Live extension session in the same workspace |
| Observation only (state, traces, DB readbacks) | Operator | `check.ts`, daemon logs/health, `rpc.ts` traces |

The fixture admin **never** performs an accepted phone answer/send or
the accepted agent progress transition. If a step needs one of those,
the harness stops and the runbook actor performs it live.

## Setup (operator)

```bash
cd web
npm run smoke:up
# record: run_id, workspace A/B ids + display names, session ids,
# agent ids, seeded baseline task ids, daemon pids/ports, mint kid/expiry
```

`fixture-up` also registers one main session per workspace through each
daemon's own loopback API and reads the agents rows back — that proves
daemon→Supabase registration/heartbeat plumbing before the phone steps.
The accepted agent heartbeat in the flows below comes from the real
extension sessions the operator runs during the run (see flow steps),
not from this setup registration.

Open `<SMOKE_APP_URL>` on the phone, install/launch the PWA, and sign
in as the phone owner (email + password from the run manifest).

## Acceptance matrix

Correlation ids recorded for every row: run id, workspace id(s),
session id(s), agent id(s), task id, question id, inbox row id +
dedup key, ack `event_id`, and wall-clock timestamps per step.

### F1 — Entry, workspace picker, agent health (tier 1: phone)

| # | Step (actor) | Expected observable | Evidence |
|---|---|---|---|
| F1.1 | Sign in as phone owner (owner) | Both `smoke alpha …` and `smoke beta …` listed by display name; routing uses workspace id | Phone capture (picker) |
| F1.2 | Select alpha, then beta (owner) | Selected workspace's agents/board only; no cross-rows | Phone captures per workspace |
| F1.3 | Isolation check: sign in as other actor (owner of beta only) | Only beta visible; alpha absent | Phone capture (tier 1) or desktop browser (tier 2 fallback, labeled) |
| F1.4 | Observe agent rows (owner) | Registered main shows Live with fresh heartbeat; after the real session ends, row ages to offline/stale per the freshness rule — silence never implies task completion | Phone captures + `check.ts --agent` readbacks |

### F2 — Progress: real agent write appears on the phone (tier 1: phone + live agent)

| # | Step (actor) | Expected observable | Evidence |
|---|---|---|---|
| F2.1 | Baseline visible (owner) | Fixture-seeded baseline task shown as pending (metadata seed, labeled as such — not the accepted write) | Phone capture + `check.ts --task` |
| F2.2 | Real main agent transitions the baseline task via `tc_*` (e.g. ready → in_progress) (agent) | Phone board updates without manual refresh on the healthy subscription; activity reflects the transition actor | Phone capture + `check.ts --task --wait-state in_progress` |
| F2.3 | Agent blocks/completes a second transition (agent) | Blocker/next-action or completion state appears verbatim; no owner PATCH path used | Phone capture + task readback |

### F3 — Ask: phone answer resumes the blocked turn (tier 1: phone + live agent)

| # | Step (actor) | Expected observable | Evidence |
|---|---|---|---|
| F3.1 | Real main starts `tc_ask` (initial prompt via its live session tools; RPC observation only) (agent) | Question row `pending`; daemon holds the turn open; phone shows the pending ask | `check.ts --question` + phone capture |
| F3.2 | Owner answers once from the phone (owner) | Answer commits to that question id; repeat/second submit does not overwrite the winning answer | Phone capture + question readback (status/answered_at) |
| F3.3 | Wake + resume (daemon/agent) | Daemon observes the change, fresh-reads the stored answer, same turn resumes with **no intervening model requests or usage** during the hold | `smoke:drive --mode ask` summary + daemon trace slice + RPC trace in run dir (recorded as RPC) |
| F3.4 | Abort case: second question, abort the turn (agent/operator) | Question row unchanged by the abort (still pending, answer fields untouched) | Question readback before/after |

### F4 — Inbox: sole attributed wake, exclusions, retry dedup (tier 1: phone + live agents)

Setup for F4: idle main session in alpha, a concurrently live subagent
in alpha, and the beta main live (for cross-workspace exclusion).

| # | Step (actor) | Expected observable | Evidence |
|---|---|---|---|
| F4.1 | Owner sends a unique marker from the phone PWA to alpha (owner) | One inbox row: `pending`, null targets, dedup key = compose action key | Phone capture + `check.ts --dedup` |
| F4.2 | Delivery (daemon/extension) | Sole attributed wake of alpha's current main; durable ack by `event_id`; row reaches acked state with target agent/session = that main | Inbox readback (`smoke:check --dedup` incl. ack event ids) + `smoke:drive --mode inbox` daemon trace slice |
| F4.3 | Exclusions (observed) | Marker text received by neither the alpha subagent nor any beta session | Drive RPC traces for alpha/beta sessions showing no marker; beta inbox has no such row |
| F4.4 | Retry the same compose action (owner, e.g. ambiguous-result retry) | No second inbox row for the dedup key; original row unchanged | `check.ts --dedup` count/readback |

### F5 — Network interruption and recovery (tier 1: phone)

| # | Step (actor) | Expected observable | Evidence |
|---|---|---|---|
| F5.1 | Phone network off (airplane mode) (owner) | UI labels data stale/offline; submits blocked; **no offline queue** — nothing is written while disconnected | Phone capture (stale state) |
| F5.2 | Upstream change while disconnected: real agent performs a `tc_*` write in alpha (agent) | Authoritative DB row changes (task state/title) unseen by the phone | `check.ts --task` readback |
| F5.3 | Reconnect (owner) | Phone reconciles to current permitted rows incl. the missed change; no replayed writes from the offline period | Phone capture + task readback match |

### Push association note (not a claim here)

If an OS notification arrives on the phone during this run, record
device/OS/browser, permission state, trigger, and observed notification
for the separate push-delivery task. This matrix neither proves nor
claims push delivery; in-app indicators above are the fallback surface.

## Abort case (summary)

F3.4 is the abort case: aborting the asking turn must leave the same
question row byte-identical in status/answer fields. Record the row
readback immediately before and after the abort.

## Teardown and absence proof (operator)

```bash
npm run smoke:down -- --run <run_id>
```

`fixture-down` stops the daemons (pid verified against each daemon's
own lock file), deletes push subscriptions, memberships, workspaces
(cascade), and fixture auth users **for the manifest ids only**, then
verifies: workspaces gone, no agents in run workspaces, no memberships
or subscriptions for run users, auth-user lookup 404, and whole-table
guard counts equal to the before-counts from `fixture-up` (pre-existing
data untouched). It exits nonzero and keeps the run dir if anything
remains. `web/.env.local` is removed only if fixture-up created it and
it is unmodified since.

## Evidence redaction rules

- Never record: passwords, scoped JWTs, signing-key material, secret /
  publishable keys in captured URLs, push subscription endpoints or
  key material, daemon local tokens, or full credential files.
- Phone captures: crop/avoid the sign-in password and any token-bearing
  screens; display names, ids, statuses, and timestamps are the
  evidence-bearing content.
- Traces: `rpc.ts`/`daemon.ts` outputs are scrubbed by the harness, but
  re-scan before publishing (JWT-shaped strings, `Bearer …`, endpoints).
- The run manifest stays in `.tmp/`; publish only redacted summaries
  (run id, workspace/agent/session/task/question/row/dedup/event ids,
  statuses, timestamps, mint kid + expiry).
