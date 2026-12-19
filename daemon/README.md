# Daemon

Per-workspace background process (Go, standard library only). It resolves
the stable workspace identity, enforces one live instance per workspace,
serves a loopback health endpoint, and shuts down gracefully on
SIGINT/SIGTERM.

## Configuration

Precedence, lowest to highest: built-in defaults, JSON config file,
environment variables, command-line flags. Missing or invalid required
values produce a clear error naming the field (never the secret value)
and a nonzero exit.

| Setting | Env var | File key | Default |
|---|---|---|---|
| Workspace folder | `TC_WORKSPACE_DIR` | `workspace_dir` | working directory |
| Config file path | `TC_DAEMON_CONFIG` | — | none (flag `-config` overrides) |
| Supabase data-API base URL | `TC_SUPABASE_URL` | `supabase_url` | required |
| Supabase API key (publishable/apikey) | `TC_SUPABASE_API_KEY` | `supabase_api_key` | required |
| Scoped access token (optional) | `TC_SUPABASE_ACCESS_TOKEN` | `supabase_access_token` | empty |
| Loopback listen address | `TC_DAEMON_LISTEN_ADDR` | `listen_addr` | `127.0.0.1:18765` |
| Local API token file | `TC_DAEMON_TOKEN_PATH` | `token_path` | `<workspace>/.tmp/daemon/token` |
| Sparse poll interval | `TC_DAEMON_POLL_INTERVAL` | `poll_interval` | `20s` |
| Heartbeat interval | `TC_DAEMON_HEARTBEAT_INTERVAL` | `heartbeat_interval` | `15s` |
| Reconnect backoff min | `TC_DAEMON_RECONNECT_BACKOFF_MIN` | `reconnect_backoff_min` | `1s` |
| Reconnect backoff max | `TC_DAEMON_RECONNECT_BACKOFF_MAX` | `reconnect_backoff_max` | `30s` |
| Shutdown timeout | `TC_DAEMON_SHUTDOWN_TIMEOUT` | `shutdown_timeout` | `10s` |
| Long-poll timeout | `TC_DAEMON_LONG_POLL_TIMEOUT` | `long_poll_timeout` | `25s` |

Flags: `-workspace`, `-listen`, `-config`, `-version`. Flags accept only
non-secret values; secrets are read from the file or the environment and
must never be placed on a command line. Relative `token_path` values are
resolved against the workspace folder.

Example config file:

```json
{
  "supabase_url": "https://example.supabase.co",
  "supabase_api_key": "...",
  "poll_interval": "20s"
}
```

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

This directory is gitignored via the `.tmp/` entry in the repository
`.gitignore`, so `git status` stays clean for workspaces in this
repository. For a standalone workspace folder, carry the same `.tmp/`
ignore entry in that folder's `.gitignore`.

## Single instance

Ownership is an atomic `mkdir` lock with a post-claim ownership
re-check. A contender that finds a live owner (health endpoint answers,
or a live pid inside the freshness horizon) exits cleanly and adopts the
running instance instead of spawning a duplicate. A lock is broken only
when it is older than the stale horizon, its health probe fails, and its
recorded pid is dead. Release never removes a lock carrying a foreign
ownership token.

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
`supabase_access_token`) is sent only in the join payload — never minted,
never logged; when absent the server falls back to the connection API
key. Subscription ids from join replies map back to tables, so events are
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
and a table/id/type/commit-timestamp derivation for other tables.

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
through `Consume` (with no reconcile callback yet — the sparse
fallback owns that signal), and exposes queue counters on the health
endpoint.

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
agent registration beyond transport session routing is supplied by
later proxy wiring, not by the entry point.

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
