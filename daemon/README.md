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
subscriber's connection state.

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
