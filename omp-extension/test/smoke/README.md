# Integrated smoke driver

Reusable live smoke for the OMP bridge: real `omp --mode rpc` sessions
plus the real built daemon against the live backend under the scoped
credential (tier 1). It is deliberately **not** part of `npm test` —
the unit/integration tiers stay fast and credential-free. The smoke
matrix asserts ordered cause-and-effect across RPC transcripts,
scoped-REST readbacks, and daemon/extension logs:

- cold daemon spawn, concurrent adoption of the same pid, `/new`
  producing a fresh session id in the same workspace (M2.1);
- skill-guided `tc_task_get` → `in_review` → exactly one `tc_task_done`
  immediately before the final message (M2.2);
- `tc_ask` holding the same turn with zero model-generation frames,
  then resuming with the exact out-of-band answer (M2.3);
- RPC `abort` freeing the held turn with the question row unchanged,
  then a normal prompt (M2.6);
- manual RPC `compact` after padding the context, with session id and
  registration unchanged and omitted-`task_id` calls still targeting
  the bound task (M2.5);
- an out-of-band inbox insert waking the idle main session with no RPC
  prompt, ack persisted, no re-injection, and a live subagent session
  receiving nothing (direct poll as the subagent also returns empty)
  (M2.4);
- heartbeat advances, clean-exit `offline`, daemon `/health` after OMP
  exits, fixture task states untouched by lifecycle (M2.7);
- cleanup proof: every fixture row the run created is deleted and
  re-probed to zero, spawned omp/daemon processes are killed, and the
  daemon port is probed down (all in a `finally` guard, so failures
  still clean up).

## Preconditions

- Installed `omp` on PATH (or `TC_SMOKE_OMP=/path/to/omp`), Node >= 22.
- Daemon binary built at the default location or via `TC_DAEMON_BIN`:

  ```bash
  # from daemon/
  go build -o ../.tmp/bin/tc-daemon ./cmd/daemon   # tc-daemon.exe on Windows
  ```

- `supabase.env` in the repo root carrying `SUPABASE_DATA_API` and
  `SUPABASE_PUBLISHABLE_KEY` (read by name only), `.tmp/scoped-token.txt`
  (scoped workspace token), and the workspace id in
  `.tmp/daemon/workspace-id` (or `TC_SMOKE_WORKSPACE_ID`). Values are
  never printed; traces are scrubbed of the loaded values.
- Loopback port 18765 free (the cold-spawn proof needs it; the driver
  exits 2 rather than adopting a foreign daemon).

Missing any of these is a precondition failure: the driver prints what
is missing and exits **2** — never a fake pass. Assertion failures
exit **1**; full pass exits **0**.

## Run

```bash
cd omp-extension
npm run smoke
```

`npm run smoke` type-builds the driver (`tsconfig.smoke.json`) into
`.tmp/t9-smoke-build/` and runs it with node. Optional flags:
`--evidence-dir=<dir>` (default `artifacts/sprint-3/evidence`),
`--repo-root=<dir>`, and `--prefix=<name>` (evidence file prefix,
default `T9-r2`).

Isolation (what is isolated vs shared): each run creates
`.tmp/t9/ws-<runId>/` (seeded `workspace-id`, a copy of the
`together-code` skill, a `.omp/config.yml` compaction threshold) and
`.tmp/t9/sessions-<runId>/` as the RPC session dir. The **workspace
identity itself is shared** — the seeded id is the repo's scoped
workspace, because the scoped token's claim must match it; fixture
rows therefore carry unique run ids and are deleted by id at the end.

## Outputs and cleanup

Evidence lands in the evidence dir under the run prefix (default
`T9-r2`): `<prefix>-rpc-main.jsonl`, `<prefix>-rpc-second.jsonl`
(redacted RPC traces; the post-`/new` session continues in the main
process trace), `<prefix>-main-stderr.log` /
`<prefix>-second-stderr.log`, `<prefix>-driver.log`, and
`<prefix>-run-summary.json` (per-scenario verdicts, fixture ids,
cleanup proof). The driver kills
only pids it spawned or read from its own isolated daemon endpoint,
deletes its fixture rows by id (questions, inbox, dependencies, tasks,
plan, agents), verifies zero remain via scoped GETs, and probes the
daemon port down. Daemon-appended audit `events` rows are metadata,
not fixtures, and are left in place. Isolated dirs under `.tmp/t9/`
are kept for inspection and listed in the summary.
