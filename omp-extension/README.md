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

2. Provide the daemon's upstream inputs **by environment variable name**
   (never on a command line, never committed). The extension inherits these
   from the OMP process environment and passes them to the daemon it spawns:

   | Env var | Meaning |
   |---|---|
   | `TC_SUPABASE_URL` | Supabase data-API base URL (daemon normalizes spellings) |
   | `TC_SUPABASE_API_KEY` | Publishable/apikey for the daemon's PostgREST client |
   | `TC_SUPABASE_ACCESS_TOKEN` | Optional scoped access token |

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
- Role mapping: OMP `main` → daemon `main`; OMP `sub` → daemon `subagent`;
  any other kind is an error.
- Later tools/jobs call the session-bound `ensureRegistered()` (exported
  from `src/session/start.ts`, also `ensureActiveRegistration()` from
  `index.ts`): after daemon loss it re-ensures and re-registers the same
  session payload before use. Repeating registration is safe because
  `/agents/register` is an upsert keyed by `(workspace_id, agent_id =
  session_id)`.

## Daemon binary discovery

The launcher resolves the daemon binary in this order:

1. Explicit option (programmatic use).
2. `TC_DAEMON_BIN` environment variable (relative paths resolve against the
   workspace folder).
3. `<workspace>/.tmp/bin/tc-daemon` (`tc-daemon.exe` on Windows) — the build
   output convention from step 1 above.

No machine-specific paths are baked in. The spawned daemon logs to
`<workspace>/.tmp/daemon/daemon.log`.

## Checks

```bash
cd omp-extension
npm install
npm run typecheck
npm test
```

Unit tests cover discovery parsing/validation, identity-mismatch rejection,
auth-header use (fake token against a localhost daemon double), concurrent
ensure convergence with a fake spawner, role mapping, and the
registration-failure-vs-healthy-listener distinction. They need no real
daemon, OMP session, or cloud credential.
