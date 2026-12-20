// Integrated smoke: real OMP RPC sessions against the real daemon (tier 1).
//
// Matrix (assertions correlate RPC transcripts with scoped-REST readbacks
// and daemon/extension logs — never prompt echoes):
//   M2.1 cold daemon spawn, concurrent adoption, `/new` fresh session id
//   M2.2 skill-guided task progress ending in one `tc_task_done`
//   M2.3 `tc_ask` same-turn hold with zero model activity, then answer
//   M2.6 `abort` frees the held turn and leaves the question row untouched
//   M2.5 manual RPC compaction retains the bound task for omitted-id calls
//   M2.4 idle wake from an inserted inbox row (no RPC prompt), ack, and a
//        live subagent session that receives nothing
//   M2.7 heartbeat advances, clean-exit offline, daemon survives OMP exit
//   cleanup: fixture rows deleted, processes killed, port probed down
//
// Owner actions are out of band only (scoped REST writes + documented RPC
// controls). Exit 0 = every scenario passed, 1 = a scenario failed,
// 2 = a precondition is missing (never a fake pass).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RpcSession,
  findOmpBinary,
  frameTypeInventory,
  killPid,
  lastAssistantText,
  messagesSince,
  readSessionFiles,
  registeredLogCount,
  textContent,
  tcCallsSince,
} from "./rpc.js";
import {
  RestClient,
  daemonHealth,
  daemonTaskWritesBetween,
  daemonPoll,
  loadCredentials,
  portIsDown,
  query,
  readIsolatedEndpoint,
  type Row,
  type SmokeCredentials,
} from "./rest.js";

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

interface Scenario {
  id: string;
  title: string;
  pass: boolean;
  notes: string[];
  data: Record<string, unknown>;
}

interface RunContext {
  repoRoot: string;
  evidenceDir: string;
  runId: string;
  workspaceDir: string;
  sessionDir: string;
  credentials: SmokeCredentials;
  rest: RestClient;
  daemonBin: string;
  ompBin: string;
  main: RpcSession | null;
  second: RpcSession | null;
  daemonPid: number | null;
  sessionIds: string[];
  planId: number | null;
  taskAId: number | null;
  taskBId: number | null;
  questionIds: number[];
  inboxId: number | null;
  agentSessionIds: string[];
  subagentSessionId: string | null;
  beatSamples: Array<{ label: string; at: string; heartbeat: string | null }>;
  scenarios: Scenario[];
  logLines: string[];
  runStartedAt: string;
  preExistingAgentKeys: Set<string>;
  prefix: string;
}

function log(ctx: RunContext, line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`;
  ctx.logLines.push(stamped);
  console.log(stamped);
}

function repoRootFrom(startDir: string): string {
  let dir = startDir;
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(path.join(dir, "omp-extension/package.json")) && existsSync(path.join(dir, "supabase.env"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return startDir;
}

function parseArgs(argv: string[]): { evidenceDir: string | null; repoRoot: string | null; prefix: string } {
  let evidenceDir: string | null = null;
  let repoRoot: string | null = null;
  let prefix = "T9-r2";
  for (const arg of argv) {
    if (arg.startsWith("--evidence-dir=")) evidenceDir = arg.slice("--evidence-dir=".length);
    if (arg.startsWith("--repo-root=")) repoRoot = arg.slice("--repo-root=".length);
    if (arg.startsWith("--prefix=")) prefix = arg.slice("--prefix=".length);
  }
  return { evidenceDir, repoRoot, prefix };
}

async function waitUntil(
  pred: () => Promise<boolean>,
  timeoutMs: number,
  stepMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await pred()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}

function scenario(ctx: RunContext, id: string, title: string): Scenario {
  const record: Scenario = { id, title, pass: true, notes: [], data: {} };
  ctx.scenarios.push(record);
  return record;
}

function check(record: Scenario, condition: boolean, note: string): boolean {
  record.notes.push(`${condition ? "PASS" : "FAIL"} ${note}`);
  if (!condition) record.pass = false;
  return condition;
}

function failScenario(record: Scenario, err: unknown): void {
  record.pass = false;
  record.notes.push(`FAIL exception: ${err instanceof Error ? err.message : String(err)}`);
}

async function agentRow(rest: RestClient, workspaceId: string, sessionId: string): Promise<Row | null> {
  const byAgent = await rest.select("agents", query({ workspace_id: `eq.${workspaceId}`, agent_id: `eq.${sessionId}` }));
  if (byAgent.length > 0) return byAgent[0]!;
  const bySession = await rest.select("agents", query({ workspace_id: `eq.${workspaceId}`, session_id: `eq.${sessionId}` }));
  return bySession.length > 0 ? bySession[0]! : null;
}

async function waitIdle(session: RpcSession, timeoutMs: number): Promise<boolean> {
  return waitUntil(async () => {
    if (session.exited !== null) return false;
    try {
      const state = await session.getState(10000);
      return !state.isStreaming;
    } catch {
      return false;
    }
  }, timeoutMs, 1000);
}

function spawnSession(ctx: RunContext, label: string): RpcSession {
  const env: Record<string, string | undefined> = {
    ...process.env,
    TC_SUPABASE_URL: ctx.credentials.dataApiBase,
    TC_SUPABASE_API_KEY: ctx.credentials.publishableKey,
    TC_SUPABASE_ACCESS_TOKEN: ctx.credentials.scopedToken,
    TC_DAEMON_BIN: ctx.daemonBin,
  };
  const traceName = label === "main" ? `${ctx.prefix}-rpc-main.jsonl` : `${ctx.prefix}-rpc-second.jsonl`;
  const stderrName = label === "main" ? `${ctx.prefix}-main-stderr.log` : `${ctx.prefix}-second-stderr.log`;
  return new RpcSession({
    label,
    binary: ctx.ompBin,
    args: [
      "--mode", "rpc",
      "--session-dir", ctx.sessionDir,
      "--approval-mode", "yolo",
      "-e", path.join(ctx.repoRoot, "omp-extension/index.ts"),
    ],
    cwd: ctx.workspaceDir,
    env,
    tracePath: path.join(ctx.evidenceDir, traceName),
    stderrPath: path.join(ctx.evidenceDir, stderrName),
    secrets: [ctx.credentials.scopedToken, ctx.credentials.publishableKey, ctx.credentials.dataApiBase],
  });
}

async function currentDaemonPid(ctx: RunContext): Promise<number | null> {
  const info = await readIsolatedEndpoint(ctx.workspaceDir);
  if (info === null) return null;
  const health = await daemonHealth(info);
  ctx.daemonPid = health.pid ?? ctx.daemonPid;
  return ctx.daemonPid;
}

async function sampleBeat(ctx: RunContext, sessionId: string, label: string): Promise<void> {
  const row = await agentRow(ctx.rest, ctx.credentials.workspaceId, sessionId);
  ctx.beatSamples.push({
    label,
    at: new Date().toISOString(),
    heartbeat: row !== null && typeof row["last_heartbeat_at"] === "string" ? row["last_heartbeat_at"] : null,
  });
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = args.repoRoot !== null ? path.resolve(args.repoRoot) : repoRootFrom(scriptDir);
  const evidenceDir = args.evidenceDir !== null
    ? path.resolve(args.evidenceDir)
    : path.join(repoRoot, "artifacts/sprint-3/evidence");
  mkdirSync(evidenceDir, { recursive: true });

  const runId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16)}`;
  const workspaceDir = path.join(repoRoot, ".tmp/t9", `ws-${runId}`);
  const sessionDir = path.join(repoRoot, ".tmp/t9", `sessions-${runId}`);

  // ---- preconditions (exit 2, never a fake pass) ----
  const loaded = await loadCredentials(repoRoot);
  const daemonCandidates = [
    process.env["TC_DAEMON_BIN"] ?? "",
    path.join(repoRoot, ".tmp/bin", process.platform === "win32" ? "tc-daemon.exe" : "tc-daemon"),
  ].filter((candidate) => candidate !== "");
  const daemonBin = daemonCandidates.map((c) => path.resolve(c)).find((c) => existsSync(c)) ?? null;
  const ompBin = findOmpBinary(process.env);
  const missing: string[] = [];
  if (!loaded.ok) missing.push(...loaded.missing);
  if (daemonBin === null) missing.push("daemon binary (build: cd daemon && go build -o ../.tmp/bin/tc-daemon(.exe) ./cmd/daemon, or set TC_DAEMON_BIN)");
  if (ompBin === null) missing.push("omp binary (PATH lookup failed; set TC_SMOKE_OMP)");
  if (!(await portIsDown(18765))) missing.push("loopback port 18765 already bound (stop the foreign daemon first; cold-spawn proof needs it free)");
  if (missing.length > 0) {
    const line = `PRECONDITION MISSING: ${missing.join("; ")}`;
    console.error(line);
    writeFileSync(path.join(evidenceDir, `${args.prefix}-run-summary.json`), JSON.stringify({ runId, exitCode: 2, missing }, null, 2));
    return 2;
  }
  if (!loaded.ok) return 2;
  const credentials = loaded.credentials;

  const ctx: RunContext = {
    repoRoot, evidenceDir, runId, workspaceDir, sessionDir, credentials,
    rest: new RestClient(credentials),
    daemonBin: daemonBin!, ompBin: ompBin!,
    main: null, second: null, daemonPid: null,
    sessionIds: [], planId: null, taskAId: null, taskBId: null,
    questionIds: [], inboxId: null, agentSessionIds: [],
    subagentSessionId: null, beatSamples: [], scenarios: [], logLines: [],
    runStartedAt: new Date().toISOString(), preExistingAgentKeys: new Set<string>(),
    prefix: args.prefix,
  };
  const ws = credentials.workspaceId;
  let exitCode = 0;
  let taskStatesBeforeExit: Record<string, unknown> = {};

  try {
    // ---- isolated workspace: seeded identity, skill copy, compaction config ----
    await mkdir(path.join(workspaceDir, ".tmp/daemon"), { recursive: true });
    await mkdir(path.join(workspaceDir, ".agents/skills/together-code"), { recursive: true });
    await mkdir(path.join(workspaceDir, ".omp"), { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(workspaceDir, ".tmp/daemon/workspace-id"), `${ws}\n`);
    await copyFile(
      path.join(repoRoot, ".agents/skills/together-code/SKILL.md"),
      path.join(workspaceDir, ".agents/skills/together-code/SKILL.md"),
    );
    await writeFile(
      path.join(workspaceDir, ".omp/config.yml"),
      "compaction:\n  thresholdTokens: 8000\n  keepRecentTokens: 2000\n",
    );
    log(ctx, `run ${runId} workspace ${ws} isolated dir ${workspaceDir}`);

    // ================= M2.1 cold spawn + adopt + /new =================
    const m21 = scenario(ctx, "M2.1", "cold spawn, concurrent adopt, /new fresh id");
    let mainSessionId = "";
    try {
      const preExisting = await ctx.rest.select("agents", `workspace_id=eq.${ws}`);
      for (const row of preExisting) {
        ctx.preExistingAgentKeys.add(`${String(row["agent_id"] ?? "")}|${String(row["session_id"] ?? "")}`);
      }
      log(ctx, `pre-existing agent rows excluded from run scope: ${preExisting.length}`);
      ctx.main = spawnSession(ctx, "main");
      log(ctx, `main omp pid ${ctx.main.pid}`);
      check(m21, await ctx.main.waitReady(60000), "main RPC ready frame");
      const state1 = await ctx.main.getState();
      mainSessionId = state1.sessionId;
      ctx.sessionIds.push(mainSessionId);
      ctx.agentSessionIds.push(mainSessionId);
      const pidAfterCold = await waitUntil(async () => (await currentDaemonPid(ctx)) !== null, 30000, 500)
        ? ctx.daemonPid : null;
      check(m21, pidAfterCold !== null, `cold spawn published daemon pid ${String(pidAfterCold)}`);
      m21.data["daemonPidCold"] = pidAfterCold;
      const row1 = await waitUntil(async () => (await agentRow(ctx.rest, ws, mainSessionId)) !== null, 30000, 1000)
        ? await agentRow(ctx.rest, ws, mainSessionId) : null;
      check(m21, row1 !== null && row1["role"] === "main" && row1["workspace_id"] === ws,
        `agent row registered for ${mainSessionId} role=${String(row1?.["role"] ?? "none")}`);

      // concurrent second session adopts the same daemon
      ctx.second = spawnSession(ctx, "second");
      log(ctx, `second omp pid ${ctx.second.pid}`);
      await ctx.second.waitReady(60000);
      const state2 = await ctx.second.getState();
      ctx.sessionIds.push(state2.sessionId);
      ctx.agentSessionIds.push(state2.sessionId);
      const pidAfterAdopt = await currentDaemonPid(ctx);
      check(m21, state2.sessionId !== mainSessionId && pidAfterAdopt === pidAfterCold && pidAfterCold !== null,
        `second session ${state2.sessionId} adopted same daemon pid ${String(pidAfterAdopt)}`);
      const row2 = await agentRow(ctx.rest, ws, state2.sessionId);
      check(m21, row2 !== null, "second session agent row registered");
      m21.data["secondSessionId"] = state2.sessionId;
      await ctx.second.close(20000);
      log(ctx, `second omp exited ${JSON.stringify(ctx.second.exited)}`);

      // /new on the main process: fresh session id, same workspace
      const beforeNew = await ctx.main.getState();
      const newResp = await ctx.main.request({ id: ctx.main.nextId("new"), type: "new_session" }, 60000);
      check(m21, newResp["success"] === true, `/new response success=${String(newResp["success"])}`);
      const afterNewReady = await waitUntil(async () => {
        const s = await ctx.main!.getState(10000);
        return s.sessionId !== "" && s.sessionId !== beforeNew.sessionId;
      }, 60000, 1000);
      const stateNew = await ctx.main.getState();
      mainSessionId = stateNew.sessionId;
      ctx.sessionIds.push(mainSessionId);
      ctx.agentSessionIds.push(mainSessionId);
      check(m21, afterNewReady && mainSessionId !== beforeNew.sessionId,
        `/new fresh session id ${mainSessionId} (was ${beforeNew.sessionId})`);
      const rowNew = await waitUntil(async () => (await agentRow(ctx.rest, ws, mainSessionId)) !== null, 30000, 1000)
        ? await agentRow(ctx.rest, ws, mainSessionId) : null;
      check(m21, rowNew !== null && rowNew["workspace_id"] === ws && rowNew["role"] === "main",
        "post-/new session registered in same workspace under the new id (session_switch rebind)");
      m21.data["mainSessionId"] = mainSessionId;
      m21.data["preNewSessionId"] = beforeNew.sessionId;
      m21.data["postNewAgentRowPresent"] = rowNew !== null;
      const oldOffline = await waitUntil(async () => {
        const row = await agentRow(ctx.rest, ws, beforeNew.sessionId);
        return row?.["status"] === "offline";
      }, 30000, 1000)
        ? await agentRow(ctx.rest, ws, beforeNew.sessionId) : null;
      check(m21, oldOffline?.["status"] === "offline",
        `pre-/new row resolved offline after switch (status=${String(oldOffline?.["status"] ?? "none")})`);
      await sampleBeat(ctx, mainSessionId, "after-switch");
      const beatPresent = await waitUntil(async () => {
        const row = await agentRow(ctx.rest, ws, mainSessionId);
        return row !== null && row["last_heartbeat_at"] != null;
      }, 30000, 1000);
      check(m21, beatPresent, "heartbeat recorded under the post-/new session id");
      m21.data["postSwitchSessionId"] = mainSessionId;
    } catch (err) {
      failScenario(m21, err);
    }
    const main = ctx.main!;
    if (main.exited !== null) throw new Error("main omp exited during M2.1; cannot continue matrix");

    // ================= fixtures (out of band, scoped REST) =================
    const plan = await ctx.rest.insert("plans", { workspace_id: ws, title: `smoke plan ${runId}`, status: "active" });
    ctx.planId = Number(plan["id"]);
    const taskA = await ctx.rest.insert("tasks", { workspace_id: ws, plan_id: ctx.planId, title: `smoke task A ${runId}`, state: "in_progress" });
    ctx.taskAId = Number(taskA["id"]);
    const taskB = await ctx.rest.insert("tasks", { workspace_id: ws, plan_id: ctx.planId, title: `smoke task B ${runId}`, state: "in_progress" });
    ctx.taskBId = Number(taskB["id"]);
    log(ctx, `fixtures plan ${ctx.planId} taskA ${ctx.taskAId} taskB ${ctx.taskBId}`);

    // ================= M2.2 skill-guided tc_task_done =================
    const m22 = scenario(ctx, "M2.2", "skill workflow: get -> in_review -> one tc_task_done");
    try {
      const fromIdx = main.frameIndex();
      const promptResult = await main.prompt(
        [
          "Follow the together-code skill workflow (load skill://together-code if available) using the tc_* tools exactly.",
          `Task id: ${ctx.taskAId}. Steps in order, no other tool calls before these:`,
          `1. Call tc_task_get with task_id ${ctx.taskAId}.`,
          `2. Call tc_task_update with task_id ${ctx.taskAId} and state in_review.`,
          `3. Call tc_task_done exactly ONCE with task_id ${ctx.taskAId}, immediately before your final message.`,
          "Final message: exactly `TASK_A_DONE`. Do not edit any files.",
        ].join("\n"),
        300000,
      );
      const calls = tcCallsSince(main, fromIdx);
      const names = calls.map((c) => c.name);
      m22.data["promptResultStatus"] = promptResult["status"];
      m22.data["tcToolSequence"] = names;
      m22.data["tcCallCodes"] = calls.map((c) => c.code.slice(0, 160));
      const doneCalls = calls.filter((c) => c.name === "tc_task_done");
      const getIdx = names.indexOf("tc_task_get");
      const updIdx = names.indexOf("tc_task_update");
      const doneIdx = names.indexOf("tc_task_done");
      check(m22, getIdx >= 0 && updIdx > getIdx && doneIdx > updIdx,
        `ordered get -> update -> done subsequence (seq=${names.join(",")})`);
      check(m22, doneCalls.length === 1, `tc_task_done called exactly once (count=${doneCalls.length})`);
      check(m22, names[names.length - 1] === "tc_task_done", "tc_task_done is the last tc call before the final message");
      const doneCall = doneCalls[0];
      if (doneCall !== undefined) {
        const afterDone = messagesSince(main, doneCall.endIndex ?? doneCall.index)
          .filter((m) => m.role === "assistant" && m.text.trim() !== "");
        check(m22, afterDone.length >= 1 && afterDone[0]!.text.includes("TASK_A_DONE"),
          "final assistant text follows the single tc_task_done");
        const writes = daemonTaskWritesBetween(ctx.workspaceDir, doneCall.ts, doneCall.endTs ?? doneCall.ts);
        m22.data["daemonTaskWritesInDoneWindow"] = writes;
        m22.data["daemonWriteCountNote"] = "daemon log lines are table-level write-ok records, not per-request PATCH counters; the one-call claim is proven by the transcript count above";
        check(m22, writes >= 1, `daemon tasks write(s) during the single tc_task_done execution (count=${writes})`);
      }
      const taskAfter = await ctx.rest.byId("tasks", ws, ctx.taskAId);
      check(m22, taskAfter?.["state"] === "done", `scoped GET task A state=${String(taskAfter?.["state"] ?? "none")}`);
    } catch (err) {
      failScenario(m22, err);
    }
    await sampleBeat(ctx, mainSessionId, "after-skill-done");

    // ================= M2.3 tc_ask answered, zero-model hold =================
    const m23 = scenario(ctx, "M2.3", "tc_ask same-turn hold, no model activity, answer resumes");
    try {
      const askMarker = `SMOKEASK-${runId}`;
      const answerText = `smoke-answer-${runId}-42`;
      const fromIdx = main.frameIndex();
      const promptId = main.sendPrompt(
        `Call tc_ask exactly once with prompt "${askMarker} which option?" and no timeout_ms. Do not call any other tool before tc_ask. When tc_ask returns, reply with exactly the word ANSWER: followed by the returned answer text verbatim (no extra spaces or words).`,
      );
      const question = await waitUntil(async () => {
        const rows = await ctx.rest.select("questions", query({ workspace_id: `eq.${ws}`, prompt: `ilike.*${askMarker}*` }));
        return rows.length > 0;
      }, 180000, 1000)
        ? (await ctx.rest.select("questions", query({ workspace_id: `eq.${ws}`, prompt: `ilike.*${askMarker}*` })))[0]!
        : null;
      if (question === null) throw new Error("question row never appeared via scoped GET");
      ctx.questionIds.push(Number(question["id"]));
      check(m23, question["status"] === "pending" && question["asking_agent_id"] === mainSessionId,
        `question ${String(question["id"])} pending, asking_agent_id == main session`);
      // hold observation window: let the wait sit, then answer out of band
      await sleep(6000);
      const midState = await main.getState(10000).catch(() => null);
      check(m23, midState !== null && midState.isStreaming, "turn still streaming (held) mid-wait via get_state");
      await ctx.rest.patch("questions", `workspace_id=eq.${ws}&id=eq.${Number(question["id"])}`, {
        status: "answered", answer: answerText, answered_at: new Date().toISOString(),
      });
      const promptResult = await main.awaitPromptResult(promptId, 180000);
      check(m23, promptResult["status"] === "completed", `prompt_result status=${String(promptResult["status"])}`);
      const finalText = lastAssistantText(main, fromIdx);
      check(m23, finalText.includes(answerText), "final text contains the exact out-of-band answer");
      const calls = tcCallsSince(main, fromIdx).filter((c) => c.name === "tc_ask");
      check(m23, calls.length === 1, `exactly one tc_ask execution (count=${calls.length})`);
      const askCall = calls[0];
      if (askCall !== undefined && askCall.endIndex !== null) {
        const inventory = frameTypeInventory(main, askCall.index, askCall.endIndex);
        m23.data["holdFrameInventory"] = inventory;
        const generationTypes = ["message_start", "message_end", "message_update", "text_delta", "thinking_delta", "toolcall_delta", "toolcall_start", "toolcall_end", "turn_start", "agent_start"];
        const offending = generationTypes.filter((t) => (inventory[t] ?? 0) > 0);
        check(m23, offending.length === 0, `zero model-generation frames during hold (inventory=${JSON.stringify(inventory)})`);
      }
      const matching = await ctx.rest.select("questions", query({ workspace_id: `eq.${ws}`, prompt: `ilike.*${askMarker}*` }));
      check(m23, matching.length === 1, `exactly one question row created (rows=${matching.length})`);
      const reread = await ctx.rest.byId("questions", ws, Number(question["id"]));
      check(m23, reread?.["status"] === "answered" && reread?.["answer"] === answerText, "question row answered with exact text");
    } catch (err) {
      failScenario(m23, err);
    }

    // ================= M2.6 abort =================
    const m26 = scenario(ctx, "M2.6", "abort frees held turn, question row unchanged");
    try {
      const abortMarker = `SMOKEABORT-${runId}`;
      const fromIdx = main.frameIndex();
      const promptId = main.sendPrompt(
        `Call tc_ask exactly once with prompt "${abortMarker} held question" and no timeout_ms. Do not call any other tool. After tc_ask returns, reply with exactly: ASK_RETURNED.`,
      );
      const question = await waitUntil(async () => {
        const rows = await ctx.rest.select("questions", query({ workspace_id: `eq.${ws}`, prompt: `ilike.*${abortMarker}*` }));
        return rows.length > 0;
      }, 180000, 1000)
        ? (await ctx.rest.select("questions", query({ workspace_id: `eq.${ws}`, prompt: `ilike.*${abortMarker}*` })))[0]!
        : null;
      if (question === null) throw new Error("abort question row never appeared");
      ctx.questionIds.push(Number(question["id"]));
      await sleep(3000);
      main.send({ type: "abort" });
      const promptResult = await main.awaitPromptResult(promptId, 120000).catch(() => null);
      m26.data["abortPromptResultStatus"] = promptResult?.["status"] ?? null;
      const freed = await waitIdle(main, 90000);
      check(m26, freed, "get_state idle after abort (turn freed)");
      const reread = await ctx.rest.byId("questions", ws, Number(question["id"]));
      check(m26, reread?.["status"] === "pending" && (reread?.["answer"] ?? null) === null && (reread?.["answered_at"] ?? null) === null,
        `question row unchanged after abort (status=${String(reread?.["status"])}, answer=${String(reread?.["answer"] ?? null)})`);
      const fromRecovery = main.frameIndex();
      await main.prompt(`Reply with exactly: RECOVERED_${runId}`, 180000);
      check(m26, lastAssistantText(main, fromRecovery).includes(`RECOVERED_${runId}`), "new prompt executes normally after abort");
      void fromIdx;
    } catch (err) {
      failScenario(m26, err);
    }

    // ================= M2.5 compaction retains bound task =================
    const m25 = scenario(ctx, "M2.5", "manual RPC compaction; omitted-id calls target bound task B");
    try {
      await sampleBeat(ctx, mainSessionId, "before-compaction-bind");
      const bindFrom = main.frameIndex();
      await main.prompt(
        `Call tc_task_get exactly once with task_id ${ctx.taskBId}, then reply with exactly: BOUND_${ctx.taskBId}. Do not call any other tool.`,
        240000,
      );
      check(m25, lastAssistantText(main, bindFrom).includes(`BOUND_${ctx.taskBId}`), "task B bound via tc_task_get");
      const registerCountBefore = registeredLogCount(main, mainSessionId);
      await sampleBeat(ctx, mainSessionId, "after-bind");
      const filler = Array.from({ length: 2600 }, (_, i) =>
        `filler line ${i} run ${i % 50 === 0 ? runId : "x"} lorem ipsum dolor sit amet consectetur adipiscing elit`).join("\n");
      const padFrom = main.frameIndex();
      await main.prompt(`Ignore the filler lines below. After them reply with exactly: PADDED_OK\n---\n${filler}`, 240000);
      check(m25, lastAssistantText(main, padFrom).includes("PADDED_OK"), "context padded for compaction");
      const stateBeforeCompact = await main.getState();
      m25.data["contextTokensBeforeCompact"] = stateBeforeCompact.contextTokens;
      const compactResp = await main.request({ id: main.nextId("c"), type: "compact" }, 240000);
      check(m25, compactResp["success"] === true, `RPC compact success=${String(compactResp["success"])} error=${String(compactResp["error"] ?? "")}`);
      const stateAfterCompact = await waitUntil(async () => {
        const s = await main.getState(10000);
        return !s.isCompacting && s.sessionId === mainSessionId;
      }, 120000, 1000)
        ? await main.getState()
        : await main.getState().catch(() => stateBeforeCompact);
      check(m25, stateAfterCompact.sessionId === mainSessionId, `session id unchanged across compaction (${stateAfterCompact.sessionId})`);
      m25.data["contextTokensAfterCompact"] = stateAfterCompact.contextTokens;
      const registerCountAfter = registeredLogCount(main, mainSessionId);
      m25.data["registerLogCountBeforeAfter"] = [registerCountBefore, registerCountAfter];
      check(m25, registerCountAfter === registerCountBefore, `no re-register across compaction (before=${registerCountBefore} after=${registerCountAfter})`);

      const postFrom = main.frameIndex();
      await main.prompt(
        [
          "Call tc_task_get with NO task_id argument at all (omit it completely).",
          "Then call tc_task_update with NO task_id argument and state in_review.",
          "Then call tc_task_done with NO task_id argument exactly once.",
          "Final message: exactly `TASK_B_DONE`. Do not pass any task id in any call.",
        ].join("\n"),
        300000,
      );
      const calls = tcCallsSince(main, postFrom);
      m25.data["postCompactionTcSequence"] = calls.map((c) => c.name);
      m25.data["postCompactionTcCodes"] = calls.map((c) => c.code.slice(0, 160));
      const tcNamed = calls.filter((c) => c.hasTaskId);
      check(m25, tcNamed.length === 0, "post-compaction calls omitted task_id");
      const getCall = calls.find((c) => c.name === "tc_task_get");
      check(m25, (getCall?.resultText ?? "").includes(String(ctx.taskBId)),
        `omitted-id tc_task_get result targets task B ${String(ctx.taskBId)}`);
      const doneCalls = calls.filter((c) => c.name === "tc_task_done");
      check(m25, doneCalls.length === 1 && (doneCalls[0]?.resultText ?? "").includes(String(ctx.taskBId)),
        "omitted-id tc_task_done targets task B once");
      const taskAfter = await ctx.rest.byId("tasks", ws, ctx.taskBId);
      check(m25, taskAfter?.["state"] === "done", `scoped GET task B state=${String(taskAfter?.["state"] ?? "none")}`);
    } catch (err) {
      failScenario(m25, err);
    }

    // ================= M2.4 idle wake + live subagent exclusion =================
    const m24 = scenario(ctx, "M2.4", "inbox insert wakes idle main without prompt; subagent excluded");
    try {
      const marker = `SMOKEWAKE-${runId}-hello`;
      const spawnFrom = main.frameIndex();
      await main.prompt(
        [
          "Use the task tool to spawn exactly ONE subagent in the background (default background mode; do not run it inline).",
          "Assignment for the subagent: run the bash command `sleep 90` once, then reply with exactly: SUB_SLEPT_DONE.",
          "After spawning, reply with exactly: SUB_SPAWNED. Do not wait for the subagent to finish.",
        ].join("\n"),
        300000,
      );
      check(m24, lastAssistantText(main, spawnFrom).includes("SUB_SPAWNED"), "main spawned subagent and yielded");
      const isRunSubagent = (r: Row): boolean => {
        const key = `${String(r["agent_id"] ?? "")}|${String(r["session_id"] ?? "")}`;
        const created = String(r["created_at"] ?? "");
        return !ctx.preExistingAgentKeys.has(key) && created >= ctx.runStartedAt &&
          !ctx.agentSessionIds.includes(String(r["session_id"] ?? ""));
      };
      const subRow = await waitUntil(async () => {
        const rows = await ctx.rest.select("agents", query({
          workspace_id: `eq.${ws}`, role: "eq.subagent",
        }));
        return rows.filter(isRunSubagent).length > 0;
      }, 90000, 1000)
        ? (await ctx.rest.select("agents", query({ workspace_id: `eq.${ws}`, role: "eq.subagent" })))
          .filter(isRunSubagent)[0]!
        : null;
      if (subRow === null) throw new Error("subagent agent row never appeared");
      ctx.subagentSessionId = String(subRow["session_id"] ?? subRow["agent_id"] ?? "");
      ctx.agentSessionIds.push(ctx.subagentSessionId);
      ctx.sessionIds.push(ctx.subagentSessionId);
      m24.data["subagentSessionId"] = ctx.subagentSessionId;
      check(m24, await waitIdle(main, 90000), "main idle before inbox insert (subagent live)");

      const promptsSentBefore = main.sentCommands.filter((c) => c.type === "prompt").length;
      const wakeFrom = main.frameIndex();
      const inbox = await ctx.rest.insert("inbox", {
        workspace_id: ws,
        target_agent_id: mainSessionId,
        target_session_id: mainSessionId,
        message: `Owner smoke message ${marker} please reply acknowledging receipt.`,
        dedup_key: marker,
        status: "pending",
      });
      ctx.inboxId = Number(inbox["id"]);
      const woke = await main.waitForFrame(
        (r) => r.frame["type"] === "message_end" &&
          String(((r.frame["message"] ?? {}) as Record<string, unknown>)["role"] ?? "") === "user" &&
          textContent(((r.frame["message"] ?? {}) as Record<string, unknown>)["content"]).includes(marker),
        180000,
        "wake user message",
        wakeFrom,
      );
      check(m24, woke !== null, "attributed wake message reached main transcript without any RPC prompt");
      const promptsSentAfterWake = main.sentCommands.filter((c) => c.type === "prompt").length;
      check(m24, promptsSentAfterWake === promptsSentBefore,
        `driver sent no prompt during wake (before=${promptsSentBefore} after=${promptsSentAfterWake})`);
      await waitIdle(main, 180000);
      const acked = await waitUntil(async () => {
        const row = await ctx.rest.byId("inbox", ws, ctx.inboxId!);
        return row?.["status"] === "acked";
      }, 90000, 1000)
        ? await ctx.rest.byId("inbox", ws, ctx.inboxId!)
        : null;
      check(m24, acked?.["status"] === "acked" && (acked?.["acked_at"] ?? null) !== null,
        `inbox ack persisted (status=${String(acked?.["status"])})`);
      await sleep(10000);
      const wakeMessages = messagesSince(main, wakeFrom).filter(
        (m) => m.role === "user" && m.text.includes(marker),
      );
      check(m24, wakeMessages.length === 1, `no re-injection on continued idle (wake messages=${wakeMessages.length})`);
      m24.data["wakeMessageAttribution"] = wakeMessages[0]?.attribution ?? null;

      // subagent isolation: transcript files carrying its session id must not contain the marker
      const files = readSessionFiles(sessionDir);
      const mine = files.filter((f) => f.text.includes(ctx.subagentSessionId!));
      check(m24, mine.length >= 1, `subagent session file(s) found (${mine.length})`);
      check(m24, mine.every((f) => !f.text.includes(marker)),
        "subagent transcript contains no wake marker");
      const mainFiles = files.filter((f) => f.text.includes(mainSessionId));
      const mainHasMarker = mainFiles.some((f) => f.text.includes(marker));
      const mainHasAgentAttribution = mainFiles.some((f) => /"attribution"\s*:\s*"agent"/.test(f.text));
      m24.data["mainSessionFileHasMarker"] = mainHasMarker;
      m24.data["mainSessionFileHasAgentAttribution"] = mainHasAgentAttribution;
      check(m24, mainHasMarker && mainHasAgentAttribution, "main session file carries marker with agent attribution");

      const info = await readIsolatedEndpoint(workspaceDir);
      if (info === null) throw new Error("daemon endpoint unreadable for direct poll");
      const poll = await daemonPoll(info, ctx.subagentSessionId, 1500);
      check(m24, poll.status === 200 && poll.messages.length === 0,
        `direct poll as subagent session returns empty (status=${poll.status} messages=${poll.messages.length})`);
      m24.data["subagentDirectPoll"] = { status: poll.status, count: poll.messages.length, timedOut: poll.timedOut };
    } catch (err) {
      failScenario(m24, err);
    }

    // ================= M2.7 lifecycle =================
    const m27 = scenario(ctx, "M2.7", "heartbeats advance; clean exit offline; daemon survives; tasks untouched");
    try {
      await sampleBeat(ctx, mainSessionId, "pre-exit");
      const beats = ctx.beatSamples.filter((s) => s.heartbeat !== null).map((s) => s.heartbeat!);
      let advances = 0;
      for (let i = 1; i < beats.length; i++) if (beats[i]! > beats[i - 1]!) advances += 1;
      m27.data["beatSamples"] = ctx.beatSamples;
      check(m27, advances >= 2, `last_heartbeat_at advanced ${advances}x across samples ${JSON.stringify(beats)}`);
      const taskABefore = await ctx.rest.byId("tasks", ws, ctx.taskAId);
      const taskBBefore = await ctx.rest.byId("tasks", ws, ctx.taskBId);
      taskStatesBeforeExit = { A: taskABefore?.["state"] ?? null, B: taskBBefore?.["state"] ?? null };
    } catch (err) {
      failScenario(m27, err);
    }

    const exitInfo = await main.close(30000);
    log(ctx, `main omp exited ${JSON.stringify(exitInfo)}`);
    try {
      const m27 = ctx.scenarios.find((s) => s.id === "M2.7")!;
      const offline = await waitUntil(async () => {
        const row = await agentRow(ctx.rest, ws, mainSessionId);
        return row?.["status"] === "offline";
      }, 60000, 1000)
        ? await agentRow(ctx.rest, ws, mainSessionId) : null;
      check(m27, offline?.["status"] === "offline",
        `clean session exit recorded offline (status=${String(offline?.["status"] ?? "none")})`);
      const info = await readIsolatedEndpoint(workspaceDir);
      const health = info !== null ? await daemonHealth(info) : null;
      check(m27, health?.ok === true && health?.status === 200,
        `daemon /health 200 after OMP exit (status=${String(health?.status ?? "none")})`);
      const taskAAfter = await ctx.rest.byId("tasks", ws, ctx.taskAId!);
      const taskBAfter = await ctx.rest.byId("tasks", ws, ctx.taskBId!);
      check(m27, taskAAfter?.["state"] === taskStatesBeforeExit["A"] && taskBAfter?.["state"] === taskStatesBeforeExit["B"],
        `lifecycle left task states untouched (A=${String(taskAAfter?.["state"])}, B=${String(taskBAfter?.["state"])})`);
    } catch (err) {
      const m27 = ctx.scenarios.find((s) => s.id === "M2.7");
      if (m27 !== undefined) failScenario(m27, err);
    }
  } catch (err) {
    log(ctx, `fatal: ${err instanceof Error ? err.message : String(err)}`);
    exitCode = 1;
  } finally {
    // ================= cleanup (always) =================
    const cleanup = scenario(ctx, "CLEANUP", "fixture rows deleted; processes killed; port down");
    const cleanupData: Record<string, unknown> = {};
    try {
      if (ctx.main !== null && ctx.main.exited === null) await ctx.main.close(15000);
      if (ctx.second !== null && ctx.second.exited === null) await ctx.second.close(15000);
    } catch (err) {
      check(cleanup, false, `closing omp sessions: ${err instanceof Error ? err.message : String(err)}`);
    }
    // daemon pid: tracked health pid, else pid-scoped kill from endpoint state
    if (ctx.daemonPid === null) await currentDaemonPid(ctx).catch(() => null);
    if (ctx.daemonPid !== null && ctx.daemonPid > 0) {
      await killPid(ctx.daemonPid);
      cleanupData["daemonPidKilled"] = ctx.daemonPid;
    }
    const portDown = await portIsDown(18765);
    cleanupData["port18765Down"] = portDown;
    check(cleanup, portDown, "daemon port down after kill (bounded probe)");

    const wsId = credentials.workspaceId;
    const deleted: Record<string, unknown> = {};
    try {
      for (const qid of ctx.questionIds) deleted[`question:${qid}`] = await ctx.rest.remove("questions", `id=eq.${qid}&workspace_id=eq.${wsId}`);
      if (ctx.inboxId !== null) deleted[`inbox:${ctx.inboxId}`] = await ctx.rest.remove("inbox", `id=eq.${ctx.inboxId}&workspace_id=eq.${wsId}`);
      for (const taskId of [ctx.taskAId, ctx.taskBId].filter((v): v is number => v !== null)) {
        deleted[`deps:${taskId}`] = await ctx.rest.remove("task_dependencies", `task_id=eq.${taskId}&workspace_id=eq.${wsId}`);
      }
      for (const taskId of [ctx.taskAId, ctx.taskBId].filter((v): v is number => v !== null)) {
        deleted[`task:${taskId}`] = await ctx.rest.remove("tasks", `id=eq.${taskId}&workspace_id=eq.${wsId}`);
      }
      if (ctx.planId !== null) deleted[`plan:${ctx.planId}`] = await ctx.rest.remove("plans", `id=eq.${ctx.planId}&workspace_id=eq.${wsId}`);
      for (const sessionId of [...new Set(ctx.agentSessionIds)]) {
        const key = `${sessionId}|${sessionId}`;
        if (ctx.preExistingAgentKeys.has(key)) continue;
        const rows = await ctx.rest.select("agents", query({ workspace_id: `eq.${wsId}`, agent_id: `eq.${sessionId}` }));
        for (const row of rows) {
          if (String(row["created_at"] ?? "") < ctx.runStartedAt) continue;
          deleted[`agent:${String(row["id"])}`] = await ctx.rest.remove("agents", `id=eq.${String(row["id"])}&workspace_id=eq.${wsId}`);
        }
      }
    } catch (err) {
      check(cleanup, false, `fixture delete: ${err instanceof Error ? err.message : String(err)}`);
    }
    cleanup.data = { deleted, ...cleanupData };
    try {
      const remaining: Record<string, number> = {};
      for (const qid of ctx.questionIds) remaining[`question:${qid}`] = (await ctx.rest.byId("questions", wsId, qid)) === null ? 0 : 1;
      if (ctx.inboxId !== null) remaining["inbox"] = (await ctx.rest.byId("inbox", wsId, ctx.inboxId)) === null ? 0 : 1;
      for (const taskId of [ctx.taskAId, ctx.taskBId].filter((v): v is number => v !== null)) {
        remaining[`task:${taskId}`] = (await ctx.rest.byId("tasks", wsId, taskId)) === null ? 0 : 1;
      }
      if (ctx.planId !== null) remaining["plan"] = (await ctx.rest.byId("plans", wsId, ctx.planId)) === null ? 0 : 1;
      for (const sessionId of [...new Set(ctx.agentSessionIds)]) {
        remaining[`agent:${sessionId}`] = (await agentRow(ctx.rest, wsId, sessionId)) === null ? 0 : 1;
      }
      cleanup.data["remaining"] = remaining;
      const leftovers = Object.entries(remaining).filter(([, v]) => v !== 0);
      check(cleanup, leftovers.length === 0, `zero fixture rows remain (leftovers=${JSON.stringify(leftovers)})`);
    } catch (err) {
      check(cleanup, false, `fixture remaining probe: ${err instanceof Error ? err.message : String(err)}`);
    }
    cleanup.data["isolatedDirs"] = { workspace: workspaceDir, sessions: sessionDir };
    cleanup.data["ompExited"] = {
      main: ctx.main?.exited ?? null,
      second: ctx.second?.exited ?? null,
    };
    if (!cleanup.pass) exitCode = 1;
  }

  if (ctx.scenarios.some((s) => !s.pass)) exitCode = 1;
  const summary = {
    runId, workspaceId: credentials.workspaceId,
    startedAt: ctx.runStartedAt,
    finishedAt: new Date().toISOString(),
    backendTier: "tier-1 (real omp RPC + real daemon + live Supabase, scoped credential)",
    workspaceDir, sessionDir,
    daemonPid: ctx.daemonPid,
    sessionIds: ctx.sessionIds,
    fixtureIds: { plan: ctx.planId, taskA: ctx.taskAId, taskB: ctx.taskBId, questions: ctx.questionIds, inbox: ctx.inboxId },
    scenarios: ctx.scenarios,
    exitCode,
  };
  writeFileSync(path.join(evidenceDir, `${ctx.prefix}-run-summary.json`), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(path.join(evidenceDir, `${ctx.prefix}-driver.log`), `${ctx.logLines.join("\n")}\n`);
  log(ctx, `done exitCode=${exitCode} scenarios=${ctx.scenarios.map((s) => `${s.id}:${s.pass ? "PASS" : "FAIL"}`).join(" ")}`);
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`smoke driver crashed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
