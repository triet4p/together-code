// Task progress, metadata-only mutation, ineligible progress, and
// the held ask wait/abort coupling — extension client/tools over a
// REAL daemon binary backed by the controlled FakeUpstream. Answers
// land as direct upstream row updates (the out-of-band owner answer),
// which the daemon must surface only from a fresh row read.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DaemonClient } from "../../src/daemon/client.js";
import {
  createCoordinationContext,
  noteTaskActivity,
  restoreRetainedContext,
  retainedTaskId,
  snapshotRetainedContext,
  RETAINED_CONTEXT_CUSTOM_TYPE,
  type CoordinationContextState,
} from "../../src/session/compaction.js";
import { TcAsk } from "../../src/tools/ask.js";
import { TcTools, TcToolError } from "../../src/tools/service.js";
import {
  daemonBinaryAvailableSync,
  ensureDaemonBinary,
  removeWorkspace,
  spawnDaemon,
  waitUntil,
  type DaemonHandle,
} from "./daemonHarness.js";
import { FakeUpstream } from "./fakeUpstream.js";

const available = daemonBinaryAvailableSync();
if (!available) {
  console.warn(
    "[integration:tasks-ask] skipped: no daemon binary and no go toolchain found; " +
      "build one (see omp-extension/README.md) or set TC_TEST_DAEMON_BIN",
  );
}
const suite = available ? describe : describe.skip;

const SESSION_ID = "fixture-session-main";
const TASK_BODY_COLUMNS: Record<string, true> = {
  workspace_id: true,
  title: true,
  state: true,
  plan_id: true,
  assignee_agent_id: true,
  blocked_reason: true,
  blocked_next_action: true,
  evidence_link: true,
  evidence_ref_id: true,
  evidence_digest: true,
};
const FORBIDDEN_BODY_KEY = /body|text|message|prompt|answer|content|transcript|description|note/i;

async function settle(ms: number): Promise<void> {
  // Negative-assertion settle only: give a hypothetical wrong write
  // path a window to appear before asserting its absence. Positive
  // waits elsewhere use condition polls, never sleeps.
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

suite("task progress and ask over the real daemon", () => {
  let upstream: FakeUpstream;
  let daemon: DaemonHandle;
  let client: DaemonClient;
  let tools: TcTools;
  let ask: TcAsk;
  const coordination: CoordinationContextState = createCoordinationContext(SESSION_ID);

  beforeAll(async () => {
    upstream = await FakeUpstream.start();
    const binary = await ensureDaemonBinary();
    daemon = await spawnDaemon({ binary, upstreamUrl: upstream.url });
    await upstream.waitForJoin();
    client = daemon.client;
    tools = new TcTools(async () => client, {
      onTaskActivity: (activity) => noteTaskActivity(coordination, activity),
    });
    ask = new TcAsk(async () => client, () => ({ sessionId: SESSION_ID, role: "main" }));
    coordination.workspaceId = daemon.workspaceId;
  }, 180_000);

  afterAll(async () => {
    await daemon?.stop();
    if (daemon !== undefined) await removeWorkspace(daemon.workspaceDir);
    await upstream?.close();
  }, 30_000);

  it("walks a task to done and sends metadata-only bodies upstream", async () => {
    const created = await tools.createTask({ title: "integration task" });
    expect(created.task.state).toBe("pending");
    const id = created.task.id;

    await tools.updateTask({ taskId: id, state: "ready" });
    await tools.updateTask({ taskId: id, state: "in_progress" });
    await tools.updateTask({ taskId: id, state: "in_review" });
    const done = await tools.taskDone({ taskId: id, evidenceRefId: "fixture-evidence-1" });
    expect(done.task.state).toBe("done");
    expect(done.task.evidence_ref_id).toBe("fixture-evidence-1");
    expect(upstream.row("tasks", id)?.["state"]).toBe("done");

    const taskWrites = upstream
      .requestsFor("POST", "tasks")
      .concat(upstream.requestsFor("PATCH", "tasks"));
    expect(taskWrites.length).toBeGreaterThanOrEqual(5);
    for (const req of taskWrites) {
      expect(req.body).not.toBeNull();
      for (const key of Object.keys(req.body as Record<string, unknown>)) {
        expect(TASK_BODY_COLUMNS[key], `unexpected task body column ${key}`).toBe(true);
        expect(FORBIDDEN_BODY_KEY.test(key), `forbidden body-shaped key ${key}`).toBe(false);
      }
    }
    // The title text rides exactly one insert body; no patch repeats it.
    const titleWrites = taskWrites.filter(
      (r) => (r.body as Record<string, unknown>)?.["title"] !== undefined,
    );
    expect(titleWrites).toHaveLength(1);
  }, 30_000);

  it("rejects ineligible progress without auto-stepping", async () => {
    const created = await tools.createTask({ title: "stuck at pending" });
    const id = created.task.id;
    const marker = upstream.requests().length;

    let caught: unknown = null;
    try {
      await tools.taskDone({ taskId: id, evidenceRefId: "fixture-evidence-2" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TcToolError);
    expect((caught as TcToolError).kind).toBe("conflict");

    expect(upstream.row("tasks", id)?.["state"]).toBe("pending");
    const writesAfter = upstream
      .requests()
      .slice(marker)
      .filter((r) => r.table === "tasks" && (r.method === "POST" || r.method === "PATCH"));
    // The single guarded done PATCH may be attempted daemon-side only
    // if validation passed it through; no intermediate stepping write
    // (ready/in_progress/in_review) may appear.
    for (const req of writesAfter) {
      const state = (req.body as Record<string, unknown> | null)?.["state"];
      expect(state).not.toBe("ready");
      expect(state).not.toBe("in_progress");
      expect(state).not.toBe("in_review");
    }
  }, 30_000);

  it("clears blocked fields to null upstream when a blocked task resumes", async () => {
    const created = await tools.createTask({ title: "blockable task" });
    const id = created.task.id;
    await tools.blockTask({
      taskId: id,
      blockedReason: "waiting on fixture API",
      blockedNextAction: "ping fixture owner",
    });
    expect(upstream.row("tasks", id)?.["blocked_reason"]).toBe("waiting on fixture API");

    const resumed = await tools.updateTask({ taskId: id, state: "ready" });
    expect(resumed.task.state).toBe("ready");
    expect(resumed.task.blocked_reason).toBeNull();
    expect(upstream.row("tasks", id)?.["blocked_reason"]).toBeNull();
    expect(upstream.row("tasks", id)?.["blocked_next_action"]).toBeNull();
  }, 30_000);

  it("holds one ask wait and resolves with the answered row", async () => {
    const askPromise = ask.ask({ prompt: "Which fixture deploy target?" });
    await waitUntil("question row created upstream", 10_000, () => upstream.rows("questions").length >= 1);
    const questionId = Number(upstream.rows("questions")[0]?.["id"]);
    // The daemon wait registers and performs its first row read
    // before the answer lands; wait for that read so the wake-up is
    // delivered to a held waiter, not raced.
    await waitUntil("daemon wait read the question row", 10_000, () =>
      upstream.requestsFor("GET", "questions").length >= 1,
    );
    // No settle needed: the waiter subscribes before its first read,
    // and its wake channel is buffered, so an answer committed from
    // here on is observed either by the wake or by the re-read.

    upstream.updateRow("questions", questionId, {
      status: "answered",
      answer: "staging",
      answered_at: new Date().toISOString(),
    });

    const result = await askPromise;
    expect(result.status).toBe("answered");
    expect(result.answer).toBe("staging");
    expect(result.questionId).toBe(questionId);
    expect(upstream.requestsFor("POST", "questions")).toHaveLength(1);
  }, 30_000);

  it("aborting a held ask cancels the wait and leaves the question row untouched", async () => {
    const before = upstream.rows("questions").length;
    const getsBefore = upstream.requestsFor("GET", "questions").length;
    const controller = new AbortController();
    const askPromise = ask.ask({ prompt: "Hold this question?" }, controller.signal);
    await waitUntil("second question row created upstream", 10_000, () =>
      upstream.rows("questions").length > before,
    );
    const pending = upstream.rows("questions").find((r) => r["status"] === "pending");
    expect(pending).toBeDefined();
    const questionId = Number(pending?.["id"]);
    await waitUntil("daemon wait read the second question", 10_000, () =>
      upstream.requestsFor("GET", "questions").length >= getsBefore + 1,
    );

    controller.abort();
    const result = await askPromise;
    expect(result.status).toBe("cancelled");
    expect(result.questionId).toBe(questionId);

    await settle(250);
    const row = upstream.row("questions", questionId);
    expect(row?.["status"]).toBe("pending");
    expect(row?.["prompt"]).toBe("Hold this question?");
    expect(row?.["answer"] ?? null).toBeNull();
  }, 30_000);

  it("retains the touched task across a compaction snapshot and reads it back from the daemon", async () => {
    const created = await tools.createTask({ title: "retained task" });
    await tools.getTask(created.task.id);
    expect(retainedTaskId(coordination)).toBe(created.task.id);

    const snapshot = snapshotRetainedContext(coordination);
    expect(snapshot).not.toBeNull();

    const restored: CoordinationContextState = createCoordinationContext(
      SESSION_ID,
      daemon.workspaceId,
    );
    const adopted = restoreRetainedContext(restored, [
      { type: "custom", customType: RETAINED_CONTEXT_CUSTOM_TYPE, data: snapshot },
    ]);
    expect(adopted?.taskId).toBe(created.task.id);
    expect(retainedTaskId(restored)).toBe(created.task.id);

    const readBack = await tools.getTask(retainedTaskId(restored) as number);
    expect(readBack.id).toBe(created.task.id);
    expect(readBack.workspace_id).toBe(daemon.workspaceId);
  }, 30_000);
});
