# Daemon

Per-workspace background process (Go, standard library only). It resolves
the stable workspace identity, enforces one live instance per workspace,
serves a loopback health endpoint, and shuts down gracefully on
SIGINT/SIGTERM.

## Configuration

Precedence, lowest to highest: built-in defaults, JSON config file,
environment variables, command-line flags. For the three Supabase
upstream fields the daemon's global credential store (below)
additionally fills any gap: per-field, a non-empty `TC_SUPABASE_*`
environment value wins over the store, and an empty one never
overrides it. Missing or invalid required values produce a clear
error naming the field (never the secret value) and a nonzero exit.
The "File key" column names keys of the optional JSON config file;
the global credential store uses the schema shown under "Global
credentials and login".

| Setting | Env var | File key | Default |
|---|---|---|---|
| Workspace folder | `TC_WORKSPACE_DIR` | `workspace_dir` | working directory |
| Config file path | `TC_DAEMON_CONFIG` | — | none (flag `-config` overrides) |
| Daemon global home | `TC_HOME` | — | `~/.together-code` |
| Supabase data-API base URL | `TC_SUPABASE_URL` | `supabase_url` | required |
| Supabase API key (publishable/apikey) | `TC_SUPABASE_API_KEY` | `supabase_api_key` | required |
| Scoped access token (optional) | `TC_SUPABASE_ACCESS_TOKEN` | `supabase_access_token` | empty |
| Loopback listen address | `TC_DAEMON_LISTEN_ADDR` | `listen_addr` | `127.0.0.1:18765` |
| Local API token file | `TC_DAEMON_TOKEN_PATH` | `token_path` | `<workspace>/.tmp/daemon/token` |
| Sparse poll interval | `TC_DAEMON_POLL_INTERVAL` | `poll_interval` | `20s` (must be 15–30s) |
| Fallback active interval | `TC_DAEMON_FALLBACK_ACTIVE_INTERVAL` | `fallback_active_interval` | `5s` |
| Fallback backoff max | `TC_DAEMON_FALLBACK_BACKOFF_MAX` | `fallback_backoff_max` | `5m` |
| Heartbeat interval | `TC_DAEMON_HEARTBEAT_INTERVAL` | `heartbeat_interval` | `15s` |
| Reconnect backoff min | `TC_DAEMON_RECONNECT_BACKOFF_MIN` | `reconnect_backoff_min` | `1s` |
| Reconnect backoff max | `TC_DAEMON_RECONNECT_BACKOFF_MAX` | `reconnect_backoff_max` | `30s` |
| Shutdown timeout | `TC_DAEMON_SHUTDOWN_TIMEOUT` | `shutdown_timeout` | `10s` |
| Long-poll timeout | `TC_DAEMON_LONG_POLL_TIMEOUT` | `long_poll_timeout` | `25s` |

Flags: `-workspace`, `-listen`, `-config`, `-version`. Flags accept only
non-secret values; secrets are read from a file or the environment and
must never be placed on a command line. Relative `token_path` values are
resolved against the workspace folder. `supabase_url` accepts the
project host base spellings `https://<ref>.supabase.co`,
`https://<ref>.supabase.co/`, `https://<ref>.supabase.co/rest/v1`, and
`https://<ref>.supabase.co/rest/v1/`; all four normalize to the host
base (the daemon appends `/rest/v1` itself). Any other path, a query,
a fragment, or userinfo is rejected at startup.

Example config file:

```json
{
  "supabase_url": "https://example.supabase.co",
  "supabase_api_key": "...",
  "poll_interval": "20s"
}
```

### Global credentials and login

Together-code owns its upstream credentials in a global store —
`~/.together-code/credentials.json` (the home directory is
`$TC_HOME` when set, else `~/.together-code`) — so a cold spawn needs
no `TC_SUPABASE_*` variables in whatever shell launched the daemon,
and the extension plays no part in the credential path. The store
holds one scoped token per workspace, because a scoped JWT is
per-workspace:

```json
{
  "supabase_url": "https://example.supabase.co",
  "supabase_api_key": "...",
  "workspaces": {
    "<workspace_id>": {"access_token": "..."}
  }
}
```

Resolution is per-field: a non-empty `TC_SUPABASE_*` environment
value (or a value from the JSON config file above) wins, and the
store fills whatever is still empty; the access token comes from
`workspaces[<this workspace's id>]`, where the id is the one already
recorded in `<workspace>/.tmp/daemon/workspace-id` (on the very first
start, before that file exists, the token is simply absent and the
daemon falls back to the API key — see the realtime section). Missing
URL or API key everywhere, the usual error names the missing field. A
present but malformed store is a startup error naming the file —
values are never logged and there is no silent fallback to partial
credentials. The store is written atomically with restrictive
permissions (owner-only file in an owner-only directory, the same
discipline as the loopback `token` file). The operator signing key
never enters the repository or the daemon — the daemon only ever
holds minted JWTs.

Populate or rotate the store from a terminal with the daemon's own
`login` subcommand:

```bash
tc-daemon login   # prompts for any value not given as a flag
tc-daemon login -workspace <workspace-id> -url <url> -apikey <key> -token <jwt>
```

Flags are `-url`, `-apikey`, `-token`, `-workspace`, and `-home`
(default `$TC_HOME` or `~/.together-code`). Any missing value is
prompted on stdin and never printed back; prefer the prompts over
the secret-bearing flags (a command line is visible in process
lists). `-workspace` defaults to the workspace-id recorded in the
current directory's `.tmp/daemon/workspace-id` state file when one
exists, and is required otherwise. A blank answer keeps an already
stored value. Validation is minimal and offline — non-empty fields,
an absolute http(s) URL, and a three-segment JWT shape — and the
summary shows only the workspace id, the Supabase host, the token
expiry when decodable, and the store path. Restart the daemon to
pick up a new or rotated token. Login is deliberately terminal-only:
typing secrets into an agent chat composer would put them in the
transcript, so there is no in-chat login command. Alternatively the
mint tool writes a freshly minted token straight into the store:
`supabase/tools/mint-token … -out ~/.together-code/credentials.json`
(preserving the URL, API key, and other workspaces' tokens;
re-running it is the rotation path).

## Workspace identity and state files

All runtime state lives in `<workspace>/.tmp/daemon/`:

- `workspace-id` — stable workspace identifier, generated once and
  created atomically under concurrency (restrictive permissions). A
  corrupt file is an error and is never silently regenerated.
- `instance.lock/owner.json` — single-instance lock metadata (pid,
  workspace id, listen address, start time).
- `token` — local loopback API token, generated once (restrictive
  permissions) and preserved across restarts.
- `endpoint.json` — extension discovery document (see
  "Loopback transport" below); rewritten on each start, removed on
  graceful shutdown, and contains no secret.
- `fallback-cursor.json` — sparse-fallback reconciliation cursors (per-table
  `(updated_at, id)` positions, rewritten atomically after each successful
  batch); a corrupt file is a startup error, a file for another workspace
  is ignored.

Credentials are deliberately NOT in this directory: the global store
in the daemon home (`~/.together-code/credentials.json`) holds the
Supabase URL, API key, and per-workspace tokens — see "Global
credentials and login" above. This directory keeps only per-workspace
runtime state.

This directory is gitignored via the `.tmp/` entry in the repository
`.gitignore`, so `git status` stays clean for workspaces in this
repository. For a standalone workspace folder, carry the same `.tmp/`
ignore entry in that folder's `.gitignore`.

## Single instance

Ownership is an atomic `mkdir` lock with a post-claim ownership
re-check. A contender that finds a live owner (health endpoint answers,
or a live pid inside the freshness horizon) exits cleanly and adopts the
running instance instead of spawning a duplicate. A lock whose owner
answers its health endpoint is never broken. Ahead of the stale horizon
(30s by default) a lock is broken only when its recorded pid is
confirmed dead on this machine and the lock is at least 2s old (the
dead-owner grace, which also covers a just-started owner). When the pid
check is inconclusive, a lock is broken only past the stale horizon, and
then only when its health probe fails and its recorded pid is not alive.
Release never removes a lock carrying a foreign ownership token.

## Health endpoint

`GET http://127.0.0.1:<port>/health` returns JSON with `ok`, `pid`,
`workspace_id`, `status`, `started_at`, `listen_addr`, and per-component
statuses. It contains no secrets or upstream URLs. Live component
statuses can be supplied per request through `ComponentsFunc` (merged
over the static map), which is the wiring point for the realtime
subscriber's connection state. As served by the daemon entry point the
endpoint sits behind the same token auth as every other transport
endpoint; the standalone `health.Handler` itself performs no auth.

## Realtime subscriber

`internal/realtime` subscribes to Supabase Realtime `postgres_changes`
(stdlib only, Phoenix protocol vsn 1.0.0 JSON framing) for one workspace:
one wildcard subscription per workspace-scoped table (`agents`, `plans`,
`tasks`, `task_dependencies`, `questions`, `inbox`, `events`), each
filtered server-side by `workspace_id=eq.<id>`. An optional short-lived
scoped access token from config (`TC_SUPABASE_ACCESS_TOKEN` /
`supabase_access_token`, or the global credential store) is sent only
in the join payload — never minted, never logged; when absent the server
falls back to the connection API key. Subscription ids from join replies
map back to tables, so events are
attributed by table. A heartbeat on the `phoenix` topic runs every 15s by
default (protocol maximum 25s) with per-ref ack tracking, and inbound
frames/messages are capped at 1 MiB (oversize is rejected before
allocation). Drops reconnect
with exponential backoff + jitter and rejoin; the backoff counter resets
after a successful join; context cancellation sends
a graceful `phx_leave`. Connection state (`healthy` / `degraded` /
`down` with timestamps and counters) is exposed via `Status()` /
`ComponentStatus()` for the health endpoint — wire it through
`health.State.ComponentsFunc`.

Change events are parsed from the observed live
`data{type,record,columns,errors,commit_timestamp}` shape (plus top-level
subscription `ids`) for INSERT/UPDATE/DELETE. A non-null `errors` field,
a non-ok `system` message, or a rejected join reply surfaces as a typed
error (`ErrChangeErrors` / `ErrSystem` / `ErrJoinRejected`), is counted
in status, and is reported to the optional `OnError` callback — never
silently swallowed and never dispatched as data. A `system` error also
forces `degraded` until the next successful (re)join; heartbeat acks
alone do not restore `healthy`. A client-side second
layer re-checks `workspace_id` and table before dispatch. Dispatch is
bounded and non-blocking: on overflow the event is dropped, the overflow
counter and `OnOverflow` callback fire, and a coalesced signal on
`ReconcileRequired()` asks the caller to reconcile — the read loop never
stalls.

## Delivery queue and dedup

`internal/delivery` owns the external-message lifecycle:
`queued → delivered → acked`, monotonic `seq` assigned at enqueue,
stable `event_id` across retries, ack by `event_id`, and
timeout-retry (default ack timeout 30s, configurable) that redelivers
the same `event_id` until acked. Acked items never redeliver. Enqueue
is idempotent: the same identity arriving via Realtime redelivery or
via the sparse fallback collapses to one item. Identity derivation
(`MessageFromChange`, `InboxInput`) uses the `events.event_id` column
when present, the inbox row's `dedup_key` plus row id for inbox rows,
and a table/id/updated_at version derivation for other tables (falling
back to type/commit-timestamp for records without a usable
`updated_at`, such as DELETE old-key records), so the fallback poll of
the same row version collapses into the Realtime-delivered item.

All paths consult one shared bounded seen-store (`internal/dedup`):
capacity 4096 keys and a 24h per-key TTL by default (both the
configurable bounds), oldest-first eviction, no unbounded growth.
Acked queue records are pruned at the same retention boundary;
queued/delivered items are never pruned. The queue and seen-store are
process-local: after a restart, missed rows are recovered by the
fallback reconciliation path rather than by persisted queue state.

`Queue.Consume` drains a realtime dispatch channel into the queue in
its own goroutine (the subscriber read loop never blocks on it) and
forwards the coalesced `ReconcileRequired()` signal to a callback. The
daemon entry point starts the realtime subscriber and drains it
through `Consume` with the sparse fallback's `Trigger` as that
callback, and exposes queue counters on the health endpoint.

## Sparse fallback reconciliation

`internal/fallback` polls PostgREST for rows changed since each
table's cursor — inbox, questions, events, agents, and tasks, the
tables delivery and question waiters consume (plans and task
dependencies are read on demand and are not polled). Each pass fetches
one bounded batch per table ordered by `(updated_at, id)`, feeds rows
through the same queue and question-waiter wake path as Realtime
(identities derived identically, so Realtime-delivered rows are
deduped, never redelivered), and advances a table's cursor only after
its batch was fully processed and persisted to `fallback-cursor.json`;
an error mid-batch leaves the cursor unchanged and the retry refetches
the batch. Only pending inbox rows are offered to the queue — delivered
or acked rows were already handed out and must not resurrect after a
restart.

Cadence follows the Realtime connection state: sparse (the configured
`poll_interval`, 15–30s, default 20s) while healthy, active
(`fallback_active_interval`, default 5s) while degraded or down, back
to sparse on recovery. The subscriber's `ReconcileRequired()` signal
and explicit triggers run an immediate pass. Failed passes back off
exponentially with equal jitter up to `fallback_backoff_max`; the
PostgREST client separately owns per-request transient retries, so
pass spacing and request retries never compound into a storm. Passes
are sequential (single-flight per table), and health reports the mode,
last success, consecutive failures, and per-table cursor positions.

On restart the poller resumes from the persisted cursors rather than
relying on the process-local dedup store (4096 keys / 24h retention),
which does not survive a restart. The only replay window is a crash
between enqueue and cursor persist, bounded by one batch per table;
those rows refetch and collapse by queue identity if still pending.
Every workspace table carries `(updated_at, id)` cursor columns; the
`0003` migration adds matching `(workspace_id, updated_at, id)` indexes
for the polled tables.

## Loopback transport

`internal/transport` is the extension-facing HTTP API on the same
loopback listener as health. It binds a literal loopback IP only —
non-loopback listen addresses are refused before any socket opens, in
both config validation and the transport itself. Every endpoint
(including health) requires `Authorization: Bearer <token>` with the
daemon token compared in constant time; missing or wrong credentials
get a generic `401 {"error":"unauthorized"}` with no detail. The token
file lives in the workspace `.tmp/daemon/` directory (gitignored via
`.tmp/`), is daemon-generated and unguessable, uses restrictive
permissions, and its value is never logged.

Discovery: on startup the daemon writes `endpoint.json` beside the
token file. The extension reads it to find the transport without
scanning ports or guessing addresses:

```json
{
  "listen_addr": "127.0.0.1:18765",
  "base_url": "http://127.0.0.1:18765",
  "token_file": "/absolute/path/to/workspace/.tmp/daemon/token",
  "workspace_id": "…"
}
```

The token value is read from `token_file`, never copied into the
discovery document. The file is removed on graceful shutdown.

Endpoints (request/response bodies are JSON; unknown fields and
oversized bodies are rejected):

| Endpoint | Body | Response |
|---|---|---|
| `POST /sessions/register` | `{"session_id": "…", "role": "main"}` (`role` is `main` or `subagent`) | `{"session_id", "role", "registered": true}` |
| `POST /sessions/unregister` | `{"session_id": "…"}` | `{"session_id", "registered": false}` (idempotent) |
| `POST /messages/poll` | `{"session_id": "…", "timeout_ms": 25000}` (`timeout_ms` optional) | `{"messages": [envelope, …], "timed_out": bool}` |
| `POST /messages/ack` | `{"event_id": "…"}` | `{"event_id", "seq", "state": "acked"}` |
| `GET /health` | — | health payload |

The shared event envelope is exactly `{"seq", "event_id", "kind",
"payload"}` — `payload` is the queued message JSON (or `{}`).

Session routing: register the OMP `session_id` with its role on
session start and unregister on shutdown; re-registration after
`/new` or a reconnect simply registers the fresh session id. Exactly
one main session is eligible at a time — registering a new main
supersedes the previous one. Only the registered main session
receives queued external messages. Subagent and unknown sessions
long-polling wait out the same hold and receive an empty
`timed_out: true` response, so no content leaks by body or timing.

Long-poll: `POST /messages/poll` holds up to the configured timeout
(default 25s, `TC_DAEMON_LONG_POLL_TIMEOUT`; a per-request
`timeout_ms` may only shorten it). It returns as soon as queued
messages are due, in `seq` order, marking them delivered in the
queue; on timeout it returns empty. Client disconnect cancels the
wait immediately, and daemon shutdown releases in-flight polls with
an empty response. Concurrent polls are safe: each due item is handed
to exactly one poll, while delivered-but-unacked items redeliver
later with the same `event_id` (at-least-once; receivers dedup).

Ack: `POST /messages/ack` keyed by `event_id` transitions queue state
to `acked` (acked items never redeliver; re-ack is idempotent, unknown
ids get `404`). When the delivery came from an inbox row, the ack is
also persisted to PostgREST (`PATCH inbox` by `workspace_id` +
`dedup_key`, setting `status=acked` and `acked_at`) before the queue
transitions — a persistence failure answers `502` with queue state
untouched so the client can retry. Other deliveries have no inbox row
to update and their ack stays queue-local.

## Domain proxy operations (extension contract)

`internal/proxy` is the non-blocking domain surface the extension
calls. The entry point wires one service bound to this daemon's
single `workspace_id` (backed by the PostgREST client above) into
the loopback transport; every route below sits behind the same
daemon-token auth as the transport endpoints (`401` when missing
or wrong, generic body, and no upstream call is made). When no
proxy service is configured the routes are absent (`404`).

All bodies are JSON. Unknown fields and oversized bodies are
rejected (`400`). An optional `workspace_id` in a mutation body
must match the daemon's workspace, otherwise `400`. Errors:
`400` validation, `404` unknown row, `409` invalid state
transition / dependency conflict / concurrent change, `502`
upstream PostgREST failure (generic `upstream request failed`
body; the redacted upstream error is logged only, never echoed).
Success bodies are the stored rows (PostgREST representations).
`created_at`/`updated_at` are database-maintained.

### Agent operations

| Endpoint | Body | Response |
|---|---|---|
| `POST /agents/register` | `{"session_id": "…", "role": "main"\|"subagent", "agent_id": "…"?}` | agent row, `status: online` |
| `POST /agents/heartbeat` | `{"agent_id": "…"? , "session_id": "…"?}` (at least one) | agent row, `status: online`, fresh `last_heartbeat_at` |
| `POST /agents/shutdown` | `{"agent_id": "…"? , "session_id": "…"? , "status": "attention_needed"\|"offline"\|"stale"?}` | agent row with that status |

`agent_id` defaults to `session_id` when omitted. Register also
registers the session in the local transport registry (a new main
supersedes the previous one); shutdown unregisters it. Heartbeat
never creates an identity: unknown agents get `404`. Shutdown
defaults to `attention_needed`. Agent writes touch only the
agents row — silence or shutdown is never converted into a task
state, and in particular never marks work done.

### Task operations

| Endpoint | Body / query | Response |
|---|---|---|
| `POST /tasks` | `{"title": "…", "state": "pending"\|"ready"\|"blocked"?, "plan_id"?, "assignee_agent_id"?, evidence refs?, blocked fields (blocked only)}` | `201` task row |
| `GET /tasks/{id}` | — | task row |
| `GET /tasks?state=&assignee_agent_id=&plan_id=&limit=` | filters optional, `limit` default 100 max 500 | `{"tasks": […​]}` |
| `PATCH /tasks/{id}` | any subset of the create fields | task row |
| `POST /tasks/{id}/dependencies` | `{"depends_on_task_id": 9}` | `201` edge row |
| `GET /tasks/{id}/dependencies` | — | `{"dependencies": […​]}` |

State machine (enforced daemon-side before any write; the database
checks are a backstop):

```
pending     -> ready, blocked
ready       -> in_progress, pending, blocked
in_progress -> in_review, ready, blocked
in_review   -> done, in_progress, blocked
blocked     -> ready
done        -> (terminal; task is frozen)
```

Tasks may be created only in `pending` (default), `ready`, or
`blocked`. `blocked` requires an explicit non-empty
`blocked_reason` and `blocked_next_action` supplied in the same
call that enters (or stays in) blocked; leaving blocked clears
both fields in the same patch, so re-blocking needs fresh values.
`done` closes in one `PATCH` (state plus any evidence refs land
together). Updates are guarded by the state read during
validation: a concurrent transition answers `409`, never a lost
update. A patch that changes nothing returns the stored row
without writing.

Evidence is accepted only as bounded reference strings —
`evidence_link` (single-line link/path, ≤2048 chars),
`evidence_ref_id` (single token, ≤256 chars), `evidence_digest`
(optional `algo:` prefix plus 32/40/64/128 hex chars; the hex
part is capped at 128 chars and the whole value, prefix
included, at 149). Multiline,
whitespace-bearing, or oversize values are rejected (`400`)
before any write; body-shaped field names are rejected as unknown
fields. Only the three reference columns are ever persisted — no
code, transcript, or file body crosses this boundary. On update,
an explicit empty evidence/assignee value clears the field.

### Question operations (blocking ask)

| Endpoint | Body | Response |
|---|---|---|
| `POST /questions` | `{"prompt": "…", "asking_agent_id": "…"? , "session_id": "…"? , "timeout_ms": 60000?}` | `201` question row, `status: pending`, no answer |
| `GET /questions/{id}` | — | question row as stored |
| `POST /questions/{id}/wait` | `{"timeout_ms": 5000?}` (optional body) | held response, see below |

Create validates before any write: `prompt` is required (≤4000
runes, may span lines); `timeout_ms`, when positive, is stored as
the row's `timeout_at` deadline (`now + timeout_ms`). The row is
inserted pending with no answer; answering is a database write by
the answering side (owner/phone), never a daemon endpoint.

`POST /questions/{id}/wait` is a held request: the daemon holds
the HTTP request inside its own process (the extension-side
caller makes one request and the model waits at zero tokens) until
exactly one of:

- the question is answered — `200 {"question_id": N, "status":
  "answered", "answer": "…", "question": {…row…}}`. Resolution
  requires a fresh database read showing `status: answered` with a
  non-empty answer; a Realtime change event only wakes the waiter,
  it is never the answer source, so a stale or fabricated answer
  cannot be reported. A question already answered when the wait
  starts returns immediately. The waiter registers before its
  first read, so an answer landing between read and wait is caught
  by the read or by the wake-up, never missed between them.
- the wait deadline elapses — `200 {"question_id": N, "status":
  "timed_out", "question": {…row…}}` with **no `answer` key
  anywhere** in the response. The deadline is the request's own
  `timeout_ms` when supplied, otherwise the stored `timeout_at`;
  with neither, the wait holds until answer/abort/shutdown. This
  question timeout is domain-level and deliberately distinct from
  the ~25s transport long-poll hold, which only bounds
  `POST /messages/poll`.
- the client disconnects/aborts — nothing is written; the wait is
  cancelled and all resources released.
- the daemon shuts down — `200 {"question_id": N, "status":
  "pending"}` (no row read during shutdown).

In every non-answer case the question row is left untouched on
the database — never deleted or modified by the wait. Concurrent
waiters on one question all resolve on the answer (broadcast):
an answer is read-only observation, so each waiter re-reads the
same stored row. Errors: `400` validation (including negative
`timeout_ms`), `404` unknown question, `502` upstream failure.

### Minimal reads

| Endpoint | Response |
|---|---|
| `GET /workspace` | this daemon's workspace row |
| `GET /plans?status=active\|archived&limit=` | `{"plans": […]}` |
| `GET /plans/{id}` | plan row |
| `GET /inbox?status=pending\|delivered\|acked&limit=` | `{"inbox": […]}` |
| `GET /inbox/{id}` | inbox row |

Inbox delivery/ack state remains owned by the delivery path above;
these are reads only.

### Audit events

Every mutation appends one `events` row (unique `event_id`,
object payload with the ids and from/to states involved):
`agent.registered`, `agent.heartbeat`, `agent.shutdown`,
`task.created`, `task.updated`, `task.transitioned`, and
`task.dependency_added` for dependency inserts, and
`question.created` for question creates. The mutation
lands first; if the audit append then fails, the call answers
`502` and the caller should treat the operation as uncertain and
re-read before retrying (patches are state-guarded, so a retry
after a landed transition reads as a no-op/conflict rather than a
duplicate transition).

## Heartbeat writes

`internal/postgrest` is a minimal stdlib PostgREST write client
(apikey header plus optional scoped bearer token from config, never
logged; transient failures retry with exponential backoff + jitter).
`internal/heartbeat` schedules liveness writes on the configured
heartbeat interval (default 15s): the workspace registry upsert
(`workspaces.id` + `display_name`, so the phone selects workspaces by
name while routing keys on `workspace_id` — the entry point defaults
the display name to the workspace folder name) followed by the agent
heartbeat when an agent registration is configured. Consecutive
failed beats at the missed threshold (default 3) mark the agent
`stale` with a best-effort write; explicit shutdown writes
`attention_needed`. Silence is never converted into a task state.
The entry point starts the workspace heartbeat loop. Session-scoped
agent registration for extension sessions is handled by the domain
proxy endpoints above (`/agents/register` also registers the local
transport session); the heartbeat loop itself stays workspace-level
unless an agent registration is configured.

## Logs

Structured JSON via `log/slog` to stderr, with central redaction of
registered secret values, credential-named attributes, bearer tokens,
database URLs, project keys, and JWT-shaped strings.

## Commands

```bash
go test ./...
go vet ./...
gofmt -l .
```
