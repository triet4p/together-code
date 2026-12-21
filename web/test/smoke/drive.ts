// drive: real OMP RPC session driver for one fixture workspace.
//
// This is the executable path behind the runbook's RPC/daemon-trace
// evidence rows (ask resume, inbox wake/exclusions). Against an up'd
// fixture run it spawns a REAL `omp --mode rpc` session in the fixture
// workspace folder (extension loaded from this repo, daemon adopted
// from the fixture's own endpoint, credentials from the run-owned
// TC_HOME store), captures the RPC transcript to a redacted JSONL trace
// in the run dir, and correlates it with the daemon log slice captured
// via daemonTraceSince (question/inbox markers, registration, wake/ack).
//
// Modes:
//   observe (default)  initial prompt via RPC -> tc_workspace_get ->
//                      bounded reply; proves session+tool+trace plumbing.
//   ask                sends the tc_ask instruction, then POLLS the DB
//                      for the pending question; the operator answers
//                      from the phone while this process stays open;
//                      drive then observes answered + same-turn result.
//                      RPC is observation/initial prompt only — never
//                      TUI proof, and never a stand-in for idle wake.
//   inbox              brings the session idle, then polls the operator-
//                      supplied inbox dedup key until acked; the phone
//                      send happens in a separate terminal/phone step.
//
// Usage:
//   node drive.js --run <run_id> [--workspace a|b] [--mode observe|ask|inbox]
//                 [--marker <text>] [--dedup <key>] [--spawn-subagent] [--timeout-ms N]

import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { daemonTraceSince, readInboxByDedup, readQuestion, type InboxRow } from "./coordinate.js";

type InboxLookup = InboxRow | null;
import { daemonExeName } from "./daemon.js";
import { loadEnv } from "./env.js";
import { loadManifest, runDir, type WorkspaceEntry, type WorkspaceKey } from "./manifest.js";
import { eq, sleep, SetupRest } from "./rest.js";
import { RpcSession } from "./rpc.js";
import { readAgentsInWorkspace } from "./seed.js";

type Mode = "observe" | "ask" | "inbox";

interface Args {
  runId: string | null;
  workspaceKey: WorkspaceKey;
  mode: Mode;
  marker: string | null;
  dedupKey: string | null;
  spawnSubagent: boolean;
  abortAfterPending: boolean;
  promptOverride: string | null;
  timeoutMs: number | null;
}

function parseArgs(argv: string[]): Args {
  const take = (flag: string): string | null => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? (argv[idx + 1] ?? null) : null;
  };
  const modeRaw = take("--mode") ?? "observe";
  const mode: Mode = modeRaw === "ask" || modeRaw === "inbox" ? modeRaw : "observe";
  const ws = take("--workspace");
  const timeoutRaw = take("--timeout-ms");
  return {
    runId: take("--run") ?? process.env["SMOKE_RUN_ID"]?.trim() ?? null,
    workspaceKey: ws === "b" ? "b" : "a",
    mode,
    marker: take("--marker"),
    dedupKey: take("--dedup"),
    spawnSubagent: argv.includes("--spawn-subagent"),
    abortAfterPending: argv.includes("--abort-after-pending"),
    promptOverride: take("--prompt"),
    timeoutMs: timeoutRaw !== null && /^\d+$/.test(timeoutRaw) ? Number(timeoutRaw) : null,
  };
}

function resolveOmpBin(configured: string): string {
  if (configured !== "omp") return configured;
  const probe = process.platform === "win32" ? spawnSync("where", ["omp"], { encoding: "utf8" }) : spawnSync("which", ["omp"], { encoding: "utf8" });
  const first = String(probe.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return first ?? "omp";
}

function daemonBinaryForRun(runPath: string): string {
  const built = path.join(runPath, "bin", daemonExeName());
  if (existsSync(built)) return built;
  const prebuilt = path.join(path.dirname(path.dirname(path.dirname(runPath))), ".tmp", "bin", daemonExeName());
  if (existsSync(prebuilt)) return prebuilt;
  throw new Error("drive: no daemon binary in run dir or .tmp/bin (run fixture-up first)");
}

function traceSummaryLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => /question|inbox|wake|ack|register|heartbeat|agent/i.test(line))
    .slice(0, 20)
    .map((line) => line.slice(0, 200));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.runId) {
    console.error("drive requires --run <run_id> (or SMOKE_RUN_ID)");
    process.exitCode = 2;
    return;
  }
  if (args.mode === "inbox" && !args.dedupKey && !args.marker) {
    console.error("drive --mode inbox requires --dedup <key> or --marker <text> (the phone-sent marker)");
    process.exitCode = 2;
    return;
  }
  const env = loadEnv();
  const manifest = loadManifest(env.repoRoot, args.runId);
  const runPath = runDir(env.repoRoot, args.runId);
  const ws: WorkspaceEntry = manifest.workspaces[args.workspaceKey];
  const rest = new SetupRest(env.supabaseUrl, env.secretKey);
  const timeoutMs = args.timeoutMs ?? (args.mode === "observe" ? 180_000 : 600_000);
  const marker = args.marker ?? `${args.runId}-ask`;

  if (!existsSync(ws.daemon.logPath)) {
    throw new Error(`drive: daemon log missing at ${ws.daemon.logPath} (is the fixture daemon up?)`);
  }
  const traceOffset = statSync(ws.daemon.logPath).size;
  const agentsBefore = await readAgentsInWorkspace(rest, ws.id);

  const sessionDir = path.join(runPath, `sessions-${args.workspaceKey}`);
  mkdirSync(sessionDir, { recursive: true });
  const childEnv: Record<string, string | undefined> = { ...process.env };
  delete childEnv["TC_SUPABASE_URL"];
  delete childEnv["TC_SUPABASE_API_KEY"];
  delete childEnv["TC_SUPABASE_ACCESS_TOKEN"];
  childEnv["TC_HOME"] = ws.daemon.homeDir;
  childEnv["TC_WORKSPACE_DIR"] = ws.daemon.workspaceDir;
  childEnv["TC_DAEMON_BIN"] = daemonBinaryForRun(runPath);

  const session = new RpcSession({
    label: `drive-${args.workspaceKey}`,
    binary: resolveOmpBin(env.ompBin),
    args: [
      "--mode", "rpc",
      "--session-dir", sessionDir,
      "--approval-mode", "yolo",
      "-e", path.join(env.repoRoot, "omp-extension", "index.ts"),
    ],
    cwd: ws.daemon.workspaceDir,
    env: childEnv,
    tracePath: path.join(runPath, `rpc-drive-${args.workspaceKey}.jsonl`),
    stderrPath: path.join(runPath, `rpc-drive-${args.workspaceKey}.stderr.log`),
    secrets: [
      env.secretKey,
      env.publishableKey,
      env.supabaseUrl,
      manifest.users.owner.password,
      manifest.users.other.password,
    ],
  });

  const summary: Record<string, unknown> = {
    runId: args.runId,
    workspaceKey: args.workspaceKey,
    workspaceId: ws.id,
    mode: args.mode,
    pid: session.pid,
  };

  try {
    const ready = await session.waitReady(60_000);
    summary["ready"] = ready;
    if (!ready) {
      summary["error"] = "omp rpc session never became ready";
      summary["stderrTail"] = session.stderrLines.join("").trim().slice(-600);
      process.exitCode = 1;
      return;
    }
    const state = await session.getState();
    summary["sessionId"] = state.sessionId;
    summary["state"] = state;

    // Extension registration reality: a NEW agents row bound to this
    // real RPC session id should appear in the fixture workspace.
    const deadlineReg = Date.now() + 30_000;
    let registeredAgent: string | null = null;
    while (Date.now() < deadlineReg) {
      const rows = await readAgentsInWorkspace(rest, ws.id);
      const hit = rows.find((r) => r.session_id === state.sessionId);
      if (hit) {
        registeredAgent = hit.agent_id;
        break;
      }
      await sleep(1500);
    }
    summary["registeredAgentId"] = registeredAgent;
    summary["agentsBefore"] = agentsBefore.map((r) => r.agent_id);

    if (args.mode === "observe") {
      const frame = await session.prompt(
        args.promptOverride ??
          "Call tc_workspace_get exactly once. Then reply with exactly: WS_OK followed by the workspace_id from the tool result. Do not call any other tool.",
        timeoutMs,
      );
      const text = session.frames.map((r) => JSON.stringify(r.frame)).join("\n");
      summary["promptResultType"] = String(frame["type"] ?? "");
      summary["wsOkSeen"] = text.includes("WS_OK") && text.includes(ws.id);
      summary["promptEchoSeen"] = args.promptOverride !== null && text.includes(args.promptOverride.slice(0, 40));
      summary["tcToolFrames"] = session.frames.filter((r) => r.frame["type"] === "tool_execution_start").length;
      if (!registeredAgent || (args.promptOverride === null && !summary["wsOkSeen"])) process.exitCode = 1;
    } else if (args.mode === "ask") {
      summary["marker"] = marker;
      const promptId = session.sendPrompt(
        `Use your tc_ask tool directly (do NOT use bash or any shell to call it) to ask the owner exactly this question: "${marker} which option?" — call tc_ask exactly once with that prompt and no timeout_ms. After calling tc_ask, do not call any other tools and do not start new segments; the tool result will return when the owner answers. When tc_ask returns, reply with exactly ANSWER: followed by the returned answer text verbatim.`,
      );
      summary["promptId"] = promptId;
      const deadline = Date.now() + timeoutMs;
      let questionId: string | null = null;
      while (Date.now() < deadline && questionId === null) {
        const rows = await rest.select<{ id: string; prompt: string; status: string }>(
          "questions",
          `${eq("workspace_id", ws.id)}&order=created_at.desc&limit=20`,
        );
        const hit = rows.find((r) => r.prompt.includes(marker));
        if (hit) questionId = hit.id;
        else await sleep(2000);
      }
      summary["questionId"] = questionId;
      if (questionId && args.abortAfterPending) {
        // F3.4 abort case: snapshot the pending row, abort the turn via
        // RPC (operator abort), then re-read: the row must be unchanged
        // (still pending, answer fields untouched).
        const before = await readQuestion(rest, ws.id, questionId);
        summary["questionBeforeAbort"] = before
          ? { status: before.status, answer: before.answer, answeredAt: before.answered_at, updatedAt: before.updated_at }
          : null;
        await session.abort(20_000).catch(() => undefined);
        summary["abortSent"] = true;
        const result = await session.awaitPromptResult(promptId, 60_000).catch(() => null);
        summary["promptResultAfterAbort"] = result !== null ? String(result["type"] ?? "") : null;
        const after = await readQuestion(rest, ws.id, questionId);
        summary["questionAfterAbort"] = after
          ? { status: after.status, answer: after.answer, answeredAt: after.answered_at, updatedAt: after.updated_at }
          : null;
        const unchanged =
          before !== null && after !== null &&
          after.status === "pending" && after.answer === null && after.answered_at === null &&
          after.updated_at === before.updated_at;
        summary["rowUnchangedByAbort"] = unchanged;
        if (!unchanged) process.exitCode = 1;
      } else if (questionId) {
        let status = "pending";
        while (Date.now() < deadline) {
          const row = await readQuestion(rest, ws.id, questionId);
          if (!row) break;
          status = row.status;
          if (status !== "pending") break;
          await sleep(2000);
        }
        summary["questionFinalStatus"] = status;
        const result = await session.awaitPromptResult(promptId, 60_000).catch(() => null);
        summary["promptResultSeen"] = result !== null;
        summary["answerMarkerSeen"] = session.frames.map((r) => JSON.stringify(r.frame)).join("\n").includes("ANSWER:");
        if (status === "pending") process.exitCode = 1;
      } else {
        process.exitCode = 1;
      }
    } else {
      // inbox: go idle first, optionally spawn a concurrent subagent,
      // then watch for the operator's phone-sent marker row.
      await session.prompt("Reply with exactly READY and stop.", 120_000);
      summary["idleReady"] = true;
      const framesAfterReady = session.frameIndex();
      summary["framesAfterReady"] = framesAfterReady;
      if (args.spawnSubagent) {
        await session.prompt(
          "Use the task tool to spawn exactly ONE subagent in the background (default background mode; do not run it inline). After spawning, reply with exactly: SUB_SPAWNED. Do not wait for the subagent to finish.",
          240_000,
        );
        const allText = session.frames.map((r) => JSON.stringify(r.frame)).join("\n");
        summary["subSpawnedSeen"] = allText.includes("SUB_SPAWNED");
        const deadlineSub = Date.now() + 90_000;
        let subAgent: string | null = null;
        const beforeIds = new Set(agentsBefore.map((r) => r.agent_id));
        while (Date.now() < deadlineSub && subAgent === null) {
          const rows = await readAgentsInWorkspace(rest, ws.id);
          // Exclude agents that predate this drive session (stale rows
          // from earlier attempts in the same workspace).
          const hit = rows.find(
            (r) => r.role === "subagent" && r.session_id !== state.sessionId && !beforeIds.has(r.agent_id),
          );
          if (hit) subAgent = hit.agent_id;
          else await sleep(2000);
        }
        summary["subagentAgentId"] = subAgent;
        summary["framesAfterSpawn"] = session.frameIndex();
      }
      const deadline = Date.now() + timeoutMs;
      const findByMarker = async (): Promise<{ row: InboxLookup; count: number }> => {
        const rows = await rest.select<InboxLookup & { message: string }>(
          "inbox",
          `${eq("workspace_id", ws.id)}&order=created_at.desc&limit=50`,
        );
        const matching = rows.filter((r) => r.message.includes(args.marker as string));
        return { row: matching[0] ?? null, count: matching.length };
      };
      let row: InboxLookup = null;
      let markerCount = 0;
      while (Date.now() < deadline) {
        if (args.dedupKey) {
          row = await readInboxByDedup(rest, ws.id, args.dedupKey);
        } else {
          const found = await findByMarker();
          row = found.row;
          markerCount = found.count;
        }
        if (row !== null && row.status !== "pending") break;
        await sleep(2000);
      }
      if (args.marker) {
        const found = await findByMarker();
        markerCount = found.count;
        row = row ?? found.row;
      }
      summary["inboxMarkerRowCount"] = args.marker ? markerCount : null;
      summary["inbox"] = row
        ? {
            id: row.id,
            status: row.status,
            dedupKey: row.dedup_key,
            targetAgentId: row.target_agent_id,
            targetSessionId: row.target_session_id,
            deliveredAt: row.delivered_at,
            ackedAt: row.acked_at,
          }
        : { found: false };
      const markerText = args.marker ?? row?.dedup_key ?? "";
      summary["markerFirstFrameIdx"] = markerText
        ? session.frames.findIndex((r) => JSON.stringify(r.frame).includes(markerText))
        : -1;
      if (!row || row.status === "pending") process.exitCode = 1;
      if (args.spawnSubagent && !summary["subagentAgentId"]) process.exitCode = 1;
    }
  } finally {
    const slice = daemonTraceSince(ws.daemon.logPath, traceOffset);
    summary["daemonTrace"] = {
      bytes: slice.text.length,
      lines: slice.text.split(/\r?\n/).filter(Boolean).length,
      matched: traceSummaryLines(slice.text),
    };
    summary["rpcFrames"] = session.frames.length;
    summary["sentCommands"] = session.sentCommands.map((c) => c.type);
    await session.close(10_000).catch(() => undefined);
    console.log(JSON.stringify(summary));
  }
}

main().catch((err: unknown) => {
  console.error(`smoke harness error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
