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
statuses. It contains no secrets or upstream URLs.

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
