# Together-code OMP bridge extension

TypeScript OMP extension that binds each OMP session to its per-workspace
Together-code daemon: on `session_start` it ensures the daemon (adopting a
healthy instance or spawning the built binary detached), then registers the
current session — real OMP session id plus mapped role — through the daemon's
agent registry. The daemon is detached and outlives OMP; exiting the session
never stops it.

## Development launch

1. Build the daemon binary (from the repository root):

   ```bash
   export PATH="$PWD/.tmp/tools/go/bin;$PATH"   # semicolon form on Windows shells
   (cd daemon && go build -o ../.tmp/bin/tc-daemon ./cmd/daemon)        # Linux/macOS/other shells
   (cd daemon && go build -o ../.tmp/bin/tc-daemon.exe ./cmd/daemon)    # Windows
   ```

2. Ensure the daemon's **global credential store** exists at
   `~/.together-code/credentials.json` (the daemon home; `TC_HOME`
   moves it — see the daemon README's "Global credentials and login"
   section). Together-code owns this store: the daemon reads it at
   startup, so **no `TC_SUPABASE_*` variables need to exist in
   whatever shell launched OMP**, and this extension plays no part in
   the credential path. Populate it once from a terminal with
   `tc-daemon login`, and mint/rotate the scoped token with
   `supabase/tools/mint-token … -out ~/.together-code/credentials.json`.
   (Login is terminal-only on purpose — secrets typed into a chat
   composer would enter the transcript.)

   The environment is only an optional override: a non-empty
   `TC_SUPABASE_URL`, `TC_SUPABASE_API_KEY`, or
   `TC_SUPABASE_ACCESS_TOKEN` inherited from the OMP process wins
   per-field over the store, and an empty one is ignored. Never place
   credentials on a command line or commit them.

   Optional daemon overrides follow the daemon README (`TC_DAEMON_CONFIG`,
   `TC_DAEMON_LISTEN_ADDR`, `TC_DAEMON_TOKEN_PATH`, …).

3. Load the extension in OMP from the workspace root:

   ```bash
   omp -e ./omp-extension
   ```

   Print/headless runs work the same way, e.g. `omp -e ./omp-extension -p "hello"`.

## How ensuring works

- Discovery reads `<workspace>/.tmp/daemon/endpoint.json` plus the
  daemon-owned `workspace-id` and token files. The workspace id and the
  loopback destination are validated **before** the bearer token is sent;
  corrupt or mismatched state fails loudly and is never "repaired" by
  minting a different workspace (the extension never writes identity files).
- `GET /health` (authenticated) adopts only a daemon reporting the
  discovered workspace id. Concurrent/repeated ensures converge on one
  detached daemon via serialized spawn (in-process + a cross-process lock
  in the state directory), health recheck, and the daemon's own
  single-instance lock.
- Registration order per session start (including after `/new`): ensure →
  `POST /agents/register` (authoritative agent-row upsert) →
  `POST /sessions/register` (transport complement, only after the agent
  write succeeds). Agent-write failure is a registration failure even when
  the listener is healthy.
- Register attempts are bounded-retried by the session binding under its
  own abort signal (never a host handler signal): a per-attempt timeout
  (independent of the short health-probe timeout, which governs health
  calls only), exponential backoff, and a total deadline. An attempt that
  aborts or is unreachable after a healthy ensure — e.g. a cold daemon's
  first upstream write outlasting one attempt — is retried with the
  identical upsert payload, so the first-ever session registers without
  needing `/new`. HTTP answers and payload mismatches are never retried;
  exhausting the bounds fails loud as a registration failure (never
  silently registered, never completed via `/sessions/register`), and
  session teardown cancels any pending retry.
- Role mapping: OMP `main` → daemon `main`; OMP `sub` → daemon `subagent`;
  any other kind is an error.
- Later tools/jobs call the session-bound `ensureRegistered()` (exported
  from `src/session/start.ts`, also `ensureActiveRegistration()` from
  `index.ts`): after daemon loss it re-ensures and re-registers the same
  session payload before use, and concurrent callers join the single
  in-flight registration instead of registering twice. Repeating
  registration is safe because `/agents/register` is an upsert keyed by
  `(workspace_id, agent_id = session_id)`.

## Tools

Every `tc_*` tool proxies through the session-bound daemon client (loopback
bearer only, via `SessionBinding.getClient()`); the daemon is authoritative
for validation, state transitions and audit. Results are returned as JSON
text with the structured payload in `details`. Daemon rejections fail the
tool call with a distinct kind — `validation` (HTTP 400), `not_found` (404),
`conflict` (409: illegal transition or concurrent change), `upstream`
(5xx/auth), or `unreachable` (dropped connection) — and never report success.

Task lifecycle (daemon-enforced): `pending → ready → in_progress →
in_review → done`, with `blocked` reachable from pending/ready/in_progress/
in_review and `blocked → ready` as the only exit; `done` is terminal.
Entry states for create are `pending`, `ready`, `blocked`.

| Tool | Inputs | Output | Errors / notes |
|---|---|---|---|
| `tc_task_create` | `title` (required), optional `state`, `plan_id`, `assignee_agent_id`, `blocked_reason`, `blocked_next_action`, `evidence_link`, `evidence_ref_id`, `evidence_digest` | `{task, reconciliation}` (`reconciliation: "applied"`) | daemon validation/conflict/upstream; see uncertain-write note below |
| `tc_task_list` | optional `state`, `assignee_agent_id`, `plan_id`, `limit` | `{tasks}` | validation/not_found/upstream/unreachable |
| `tc_task_get` | `task_id` (optional; defaults to the session's retained task — see Compaction below) | `{task}` | validation/not_found/upstream/unreachable |
| `tc_task_update` | `task_id` (optional; defaults as above) plus any of `title`, `state`, `plan_id`, `assignee_agent_id`, `blocked_reason`, `blocked_next_action`, `evidence_link`, `evidence_ref_id`, `evidence_digest` (only provided fields are sent; empty evidence/assignee clears) | `{task, reconciliation}` | illegal transitions surface the daemon 409 verbatim — never auto-stepped; empty patch fails pre-flight with no daemon call |
| `tc_task_done` | `task_id` (optional; defaults as above), optional `evidence_link`, `evidence_ref_id`, `evidence_digest` (references only) | `{task, reconciliation}` with `state=done` | one guarded PATCH (`in_review → done`); illegal hops are rejected, never retried through intermediate states |
| `tc_block` | `task_id` (optional; defaults as above), `blocked_reason`, `blocked_next_action` (both required, non-empty) | `{task, reconciliation}` with `state=blocked` | missing/empty reason or next action fails pre-flight with **zero** daemon calls |
| `tc_task_dependency_add` | `task_id`, `depends_on_task_id` | `{dependency, reconciliation}` | daemon rejects self-edges, duplicates and cycles (409) |
| `tc_task_dependencies_list` | `task_id` (optional; defaults as above) | `{dependencies}` | validation/not_found/upstream/unreachable |
| `tc_workspace_get` | — | `{workspace}` | upstream/unreachable |
| `tc_plans_list` | optional `status` (`active`/`archived`), `limit` | `{plans}` | validation/upstream/unreachable |
| `tc_plan_get` | `plan_id` | `{plan}` | validation/not_found/upstream/unreachable |
| `tc_inbox_list` | optional `status` (`pending`/`delivered`/`acked`), `limit` | `{inbox}` | read-only: never forwards text, never changes delivery state |
| `tc_inbox_get` | `inbox_id` | `{inbox}` | read-only: never forwards text, never changes delivery state |
| `tc_ask` | `prompt` (required), optional positive `timeout_ms` | `{status, question_id, answer?, question?}` where `status` is `answered` (answer text present), `timed_out` (deadline expired, no answer), `pending` (daemon shutdown interrupted the wait), or `cancelled` (OMP abort freed the turn; the question row is left untouched) | main-session only: subagents are refused pre-flight with `tc_block` guidance and zero daemon calls; invalid timeout/prompt likewise. One create + one held wait, no retry/poll; transport/upstream failures fail distinctly |

Evidence fields accept reference-shaped values only (bounded
link/id/digest strings the daemon validates); progress text bodies are
rejected daemon-side and never sent.

**Uncertain writes:** if a mutation response is lost (HTTP 502 or dropped
connection), the tool reconciles by safe GET read-back of the target and
reports `reconciliation: "landed"` (read-back carries the intended values),
or fails distinctly as `uncertain` with outcome `not_landed` (read-back
shows the write did not land) or `unknown` (read-back failed/ambiguous).
A mutation is never blindly re-POSTed or re-PATCHed.

`tc_ask` creates one question row and holds one wait request for it
inside the daemon (no general HTTP deadline; the stored per-question
deadline from `timeout_ms` governs, or no deadline when omitted).
The owner answers out of band — there is no daemon answer endpoint —
and the daemon reports only what a fresh row read shows. Inbox
delivery acknowledgement is deliberately not part of this tool set.

## Inbox forwarding job

On `session_start` for a **main** session only, the extension starts a
process-side background job (`src/inbox/job.ts`) that long-polls the
daemon delivery queue and forwards external inbox messages into the
session. It is the only delivery path for inbox content: `tc_inbox_list`
/ `tc_inbox_get` stay read-only, and no LLM-side polling exists anywhere.

- **Mechanism:** the real `ctx.startAsyncJob` when the host provides
  it (omp 19.8.3 does whenever the session has a job manager); only
  when absent at runtime does the identical loop run process-side
  under an abort controller, with the same cancel-on-shutdown
  semantics. Either way the job ends with the session.
- **Gating (double):** the job starts only when `ctx.agent.kind ===
  "main"` and the T1 binding role is `main` — subagent/unknown sessions
  never start it and never poll. The loop rechecks "still this main
  session" immediately before every forward; identity loss stops the
  loop instead of forwarding under a stale identity.
- **Loop:** each iteration re-resolves the transport through the T1
  binding (`getClient()` re-ensures/re-registers after daemon loss),
  then `POST /messages/poll` with the **current** session id. Returned
  envelopes are processed in `seq` order.
- **Filtering:** only actionable inbox deliveries forward — kind
  `inbox:insert`/`inbox:update` whose row payload has `status:
  "pending"` and non-empty `message` text (targeted at this session
  when a target is present). Task/agent/question/status changes,
  inbox deletes, and delivered/acked rows are skipped with no forward
  and no ack.
- **Injection + ack:** `pi.sendUserMessage(text, { attribution:
  "agent" })` is the sole injection path; `POST /messages/ack`
  follows only after that handoff resolves. A rejected handoff is
  never acked or deduped, so daemon redelivery retries it.
- **Dedup / retry:** handed-off event ids are remembered by the live
  receiver **before** acking (bounded, FIFO-evicting; the daemon's
  persisted ack is the primary guard). An ack failure (the daemon
  answers 502 when ack persistence fails, leaving the item
  retry-eligible) therefore redelivers to an ack-only retry — never a
  re-injection by the same receiver.

**Boundary (at-least-once, not exactly-once):** a crash between
handoff and ack loses the in-process dedup memory, so the next
receiver re-injects the message. That window is inherent to
handoff-then-ack delivery and is recorded honestly rather than
hidden. Supersession is caught on both sides: within this process
(`/new`, shutdown, child lifecycles) by the pre-forward recheck
over the owning session's record, and across processes by the
daemon rechecking main eligibility immediately before each queue
drain, so a superseded session's held poll receives nothing and
consumes nothing. Full RPC idle-wake transcript proof is owned by
the later RPC tier, not this job.

## Session liveness and teardown

Liveness is owned per session by the extension (`src/session/lifecycle.ts`),
not by the daemon's own heartbeat. The daemon heartbeat
(`daemon/internal/heartbeat`, default interval 15s, stale after 3
consecutive failed beats — a ~45s window) is workspace/entrypoint-level:
it beats at most one configured agent identity. Extension sessions are
registered under their own session ids, so each one beats its own row.

- **Per-session heartbeat:** every registered session — main and
  subagent alike — runs one heartbeat loop that beats immediately on
  start, then every `DEFAULT_HEARTBEAT_INTERVAL_MS` (10s), via
  `POST /agents/heartbeat` with its own `session_id` + `agent_id`
  (from its session record; the daemon defaults agent_id to
  session_id at registration). 10s sits safely below the daemon stale
  window (~45s = 3 × 15s): a few lost beats stay inside the window,
  without per-second write load. Each iteration re-resolves the
  transport through the session binding (re-ensures/re-registers after
  daemon loss) and rechecks that this record is still the live one.
  A failed beat is logged and counted; the loop continues to the next
  interval.
- **Clean shutdown:** on `session_shutdown` the extension first
  cancels and drains that session's heartbeat loop and inbox job
  (in-flight poll/beat aborted; no forward or beat after disposal),
  then sends `POST /agents/shutdown` with `{session_id, agent_id,
  status: "offline"}` explicitly — the daemon otherwise defaults
  shutdown status to `attention_needed`. Drain-before-write matters:
  a beat landing after the offline write would stamp the row back
  online. On success the daemon also drops the session's local
  delivery eligibility. The whole teardown is bounded to a 1800ms
  ceiling derived from OMP's 2-second `session_shutdown` handler
  budget: drain ≤450ms, offline write ≤1080ms, unregister fallback
  ≤450ms, each phase also capped by the budget remaining. A hung
  drain proceeds after its slice (loops already cancelled, so no
  post-disposal forward/beat is possible); a hung offline write
  settles as `unreachable` with no fallback claim; the fallback runs
  only after a fast primary failure with budget remaining.
- **Replacement:** a new main supersedes other mains in-process by
  draining only their loops/jobs and recording only their identities
  offline; child sessions are untouched. A same-session restart
  drains the old loops with no offline write (the identity lives on
  under the new binding) and starts exactly one successor loop — no
  duplicate heartbeat or delivery jobs after `/new`-equivalent
  rebinds.
- **Fallback:** if the shutdown write fails but the daemon is still
  reachable, teardown sends `POST /sessions/unregister {session_id}`,
  which removes only local delivery eligibility. That does **not**
  attest a persisted `offline` agents status, and teardown reports
  it as `local-unregister`, not `offline`.
- **Daemon unreachable:** if neither write lands, teardown reports
  `unreachable` honestly. It never invents a persisted offline
  status, and lifecycle events never infer task completion or any
  task state change — heartbeat/shutdown paths call only the
  agents/sessions endpoints and write no task rows.

## Compaction and coordination-context retention

OMP compaction replaces model-visible context; it does not restart
extensions or change the session id. This extension keeps the session's
active coordination ids — workspace id, plan id, and the last task id the
session loaded or acted on (`tc_task_create` result, `tc_task_get`,
`tc_task_update`, `tc_task_done`, `tc_block`, `tc_task_dependency_add`) —
in the per-session record (`src/session/compaction.ts`), which compaction
does not clear. Nothing is bound until a tool actually touches a task:
an unbound session retains nothing and invents no ids.

- **Retention at compaction:** the `session_before_compact` handler
  persists a snapshot of the bound ids — `sessionId`, `workspaceId`,
  `planId`, `taskId`, nothing else — through OMP's supported custom-entry
  surface (`pi.appendEntry`, which the host persists as a
  `{type: "custom", customType, data}` session entry). Custom entries are
  local session state, not model messages and not daemon traffic: no
  transcript text and no compaction summary are written, and nothing is
  sent upstream (there is no retention endpoint, by design). The handler
  never cancels the compaction and never supplies a replacement summary;
  the host compactor runs untouched. If the host has no working
  `appendEntry`, the in-process record still carries the ids for the
  next turn in this process.
- **Restore:** on `session_start` (initial start, resume, or same-session
  restart) the record re-adopts the latest persisted snapshot from the
  session's entry listing when the host exposes one, but only when the
  snapshot's session id matches this session and — when both sides know
  it — its workspace id matches too. Retained context therefore never
  crosses session or workspace boundaries, and a malformed or foreign
  latest snapshot blocks adoption instead of falling back to an older
  one.
- **Defaulting after compaction:** `tc_task_get`, `tc_task_update`,
  `tc_task_done`, `tc_block`, and `tc_task_dependencies_list` accept an
  omitted `task_id`, defaulting to the session's retained task, so a
  post-compaction coordination action targets the original task.
  Explicit ids always win and rebind the retained task on success. With
  no retained task, an omitted id fails validation exactly as a missing
  required id did — pre-flight, with zero daemon calls. Every other tool
  contract is unchanged; the daemon remains authoritative for all
  validation and transitions.
- **Status events:** `auto_compaction_start` / `auto_compaction_end`
  (and the `manual_compaction_*` counterparts) are observed and recorded
  locally as scalar status (kind, reason/action/mode, aborted,
  will-retry, skipped, whether an error was present) plus a log line.
  The compaction result and error text are never read, retained, or
  forwarded. Status handling never wakes the model (no
  `sendUserMessage`), never re-registers the session, and never calls
  the daemon — the session id and registration are unchanged by
  compaction.

Fixture tests (`test/unit/compaction.test.ts`) prove this extension-side
continuity through a simulated compaction cycle against the localhost
daemon double. They do not by themselves prove that a real host
compaction retains model-visible context; that is verified by driving a
documented real compaction command (and a controlled automatic
compaction for the status events) in a live session.

## Daemon binary discovery

The launcher resolves the daemon binary in this order:

1. Explicit option (programmatic use).
2. `TC_DAEMON_BIN` environment variable (relative paths resolve against the
   workspace folder).
3. `<workspace>/.tmp/bin/tc-daemon` (`tc-daemon.exe` on Windows) — the build
   output convention from step 1 above.

No machine-specific paths are baked in. The spawned daemon logs to
`<workspace>/.tmp/daemon/daemon.log`.

## Agent skill

The agent-facing workflow for these tools lives in the workspace skill
`.agents/skills/together-code/SKILL.md` (repo root, not inside this
package). OMP discovers workspace skills automatically: a session
started in this repo lists `together-code` in its skills listing from
the skill's frontmatter `name` and `description` — no flag, config, or
explicit load path is needed. Verify with `omp skill list` or
`omp render-system` (the skill appears in the `<skills>` listing;
`--no-skills` removes it). Agents load the full text on demand via
`skill://together-code`. The skill covers every `tc_*` tool by exact
name, local `ask` versus main-only `tc_ask`, the subagent `tc_block`
path, `tc_task_done` eligibility, inbox delivery, compaction
task-id defaulting, and the hard prohibitions. A unit test
(`test/unit/skill-content.test.ts`) pins the skill to the registered
tool names so the guidance cannot silently drift from the tool surface.

## Integrated smoke (live, tier 1)

`test/smoke/` holds a reusable driver that runs the whole bridge
matrix against real OMP RPC sessions and the real daemon under the
scoped credential: cold spawn/adopt/`/new`, skill-guided `tc_task_done`,
the `tc_ask` zero-model hold, abort, post-compaction omitted-id
targeting, idle wake without a prompt (with a live subagent excluded),
and lifecycle — with transcript-correlated assertions, redacted JSONL
traces, and full cleanup proof. It is separate from the gates below
and never part of `npm test`. Preconditions (installed `omp`, built
daemon binary, credential files by name, free daemon port), the run
command (`npm run smoke`), outputs, and cleanup scope are documented
in [`test/smoke/README.md`](test/smoke/README.md).

## Checks

```bash
cd omp-extension
npm install
npm run typecheck
npm run test:unit          # fast unit tier (test/unit)
npm run test:integration   # real daemon binary + controlled upstream (test/integration)
npm test                   # both tiers
```

These three commands are the gates. There is deliberately no formatter
check: the repo configures no formatter for this package, and adding one
now would reformat unrelated files; `tsc --noEmit` plus the two test tiers
are the pinned checks until a formatter is adopted repo-wide.

Unit tests cover discovery parsing/validation, identity-mismatch rejection,
auth-header use (fake token against a localhost daemon double), concurrent
ensure convergence with a fake spawner, role mapping, the
registration-failure-vs-healthy-listener distinction, per-session
lifecycle (heartbeat cadence/identity, child isolation, replacement
drain, explicit-offline shutdown, unregister fallback, unreachable
honesty), and compaction retention (id snapshots through the
custom-entry surface, omitted-id defaulting to the retained task,
unbound-session emptiness, status-event isolation, session/workspace
boundary guards) against fake transports and the localhost daemon
double. They need no real daemon, OMP session, or cloud credential.

Integration tests (`test/integration/`) run the extension client,
launcher, tools, ask, inbox job, and lifecycle code against the real
built daemon binary pointed at a loopback FakeUpstream double
(`test/integration/fakeUpstream.ts`: in-memory PostgREST plus Phoenix
Realtime). They cover daemon adoption/recovery, task progress with
metadata-only upstream bodies, ineligible-progress rejection, the held
`tc_ask` wait and its abort coupling, inbox forward/ack including
ack-failure redelivery without re-forwarding, lifecycle teardown, and
compaction retention read back through the real daemon. Contract
fixtures with provenance live in `test/fixtures/`. The daemon binary
is taken from `TC_TEST_DAEMON_BIN`, a prebuilt `.tmp/bin/tc-daemon`,
or built once per run with `go build` into `.tmp/integration/bin`; when no
binary and no go toolchain exist the suites skip with a clear message.
No live credential, no real OMP session, and no `supabase.env` are
needed; all ids and keys in fixtures are synthetic. Run them twice to
confirm determinism before relying on a result.
