// Compaction-cycle fixture coverage for coordination-context retention
// (src/session/compaction.ts and its wiring in index.ts / tools).
//
// These tests drive the extension factory against the localhost fake
// daemon and simulate the host compaction cycle: bind a task through a
// tool, invoke `session_before_compact`, invoke the auto/manual
// compaction status handlers, then act again. They prove extension-side
// identity continuity and stable session scope. They do NOT prove that a
// real host compaction retains model-visible context — that requires
// driving a real compaction in a live session (owned by end-to-end
// verification, not this fixture).
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension, { getSessionRecord } from "../../index.js";
import { DaemonHttpError, type TaskRow } from "../../src/daemon/client.js";
import {
  RETAINED_CONTEXT_CUSTOM_TYPE,
  createCoordinationContext,
  handleCompactionStatus,
  handleSessionBeforeCompact,
  noteTaskActivity,
  restoreFromSessionManager,
  restoreRetainedContext,
  retainedTaskId,
  snapshotRetainedContext,
  type TaskActivity,
} from "../../src/session/compaction.js";
import { TcToolError, TcTools, type TcTransport } from "../../src/tools/service.js";
import type {
  ExtensionAPILike,
  ExtensionContextLike,
  ToolDefinitionLike,
} from "../../src/types.js";
import { FAKE_WS, startFakeDaemon, type FakeDaemon } from "../helpers/fakeDaemon.js";

const WS_A = "aaaaaaaa-0000-0000-0000-000000000001";
const WS_B = "bbbbbbbb-0000-0000-0000-000000000002";

type Handler = (event: unknown, ctx: ExtensionContextLike) => Promise<void> | void;

interface StoredEntry {
  type: string;
  customType: string;
  data: unknown;
}

interface FakePi {
  pi: ExtensionAPILike;
  handlers: Map<string, Handler>;
  tools: Map<string, ToolDefinitionLike>;
  sent: { text: string; attribution?: string }[];
  entries: StoredEntry[];
}

function fakePi(): FakePi {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, ToolDefinitionLike>();
  const sent: { text: string; attribution?: string }[] = [];
  const entries: StoredEntry[] = [];
  const piImpl = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerTool(definition: ToolDefinitionLike) {
      tools.set(definition.name, definition);
    },
    sendUserMessage: async (text: string, options?: { attribution?: string }) => {
      sent.push({ text, attribution: options?.attribution });
    },
    // Mirrors the host wiring: pi.appendEntry persists a custom entry in
    // this (fixture) session's entry listing.
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
  };
  // Fixture boundary: one name-keyed handler registry stands in for all
  // ExtensionAPI overloads; handlers run only with plain event objects.
  const pi = piImpl as unknown as ExtensionAPILike;
  return { pi, handlers, tools, sent, entries };
}

function fakeCtx(
  workspace: string,
  kind: string,
  sessionId: string,
  entries: StoredEntry[],
): ExtensionContextLike {
  return {
    cwd: workspace,
    agent: { kind },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [...entries],
    },
    ui: { notify: () => undefined },
  };
}

const daemons: FakeDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await daemon.close();
  }
});

async function freshWorkspace(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

async function startDaemon(
  workspace: string,
  workspaceId: string,
): Promise<FakeDaemon> {
  const daemon = await startFakeDaemon(workspace, { workspaceId, pollDelayMs: 25 });
  daemons.push(daemon);
  return daemon;
}

async function invokeHandler(
  fake: FakePi,
  name: string,
  event: unknown,
  ctx: ExtensionContextLike,
): Promise<void> {
  const handler = fake.handlers.get(name);
  if (handler === undefined) throw new Error(`no ${name} handler registered`);
  await handler(event, ctx);
}

async function execTool(
  fake: FakePi,
  name: string,
  params: Record<string, unknown>,
): Promise<{ details?: Record<string, unknown> }> {
  const def = fake.tools.get(name);
  if (def === undefined) throw new Error(`no tool ${name} registered`);
  const out = await def.execute("call-1", params);
  return out as { details?: Record<string, unknown> };
}

async function shutdownSession(fake: FakePi, ctx: ExtensionContextLike): Promise<void> {
  await invokeHandler(fake, "session_shutdown", {}, ctx);
}

describe("retention state primitives", () => {
  it("binds only valid task ids and never crosses a workspace boundary", () => {
    const state = createCoordinationContext("sess-1", WS_A);
    expect(snapshotRetainedContext(state)).toBeNull();
    expect(retainedTaskId(state)).toBeUndefined();

    for (const bad of [0, -1, 1.5, Number.NaN]) {
      noteTaskActivity(state, { taskId: bad });
      expect(state.taskId).toBeNull();
    }
    noteTaskActivity(state, { taskId: 42, workspaceId: WS_A, planId: 5 });
    expect(state.taskId).toBe(42);
    expect(state.planId).toBe(5);
    expect(retainedTaskId(state)).toBe(42);
    expect(snapshotRetainedContext(state)).toEqual({
      sessionId: "sess-1",
      workspaceId: WS_A,
      planId: 5,
      taskId: 42,
    });

    // A touch from another workspace is ignored wholesale.
    noteTaskActivity(state, { taskId: 99, workspaceId: WS_B, planId: 9 });
    expect(state.taskId).toBe(42);
    expect(state.planId).toBe(5);

    // Explicit null plan clears; omitted plan leaves it alone.
    noteTaskActivity(state, { taskId: 42, planId: null });
    expect(state.planId).toBeNull();
    noteTaskActivity(state, { taskId: 43 });
    expect(state.planId).toBeNull();
    expect(state.taskId).toBe(43);
  });

  it("restores only the latest own-session snapshot and never falls back to an older one", () => {
    const entry = (data: unknown): StoredEntry => ({
      type: "custom",
      customType: RETAINED_CONTEXT_CUSTOM_TYPE,
      data,
    });
    const good = {
      sessionId: "sess-1",
      workspaceId: WS_A,
      planId: 5,
      taskId: 42,
    };
    const entries: unknown[] = [
      "noise",
      entry({ ...good, taskId: 1 }),
      { type: "message", data: "ignored" },
      entry(good),
    ];

    const state = createCoordinationContext("sess-1", WS_A);
    expect(restoreRetainedContext(state, entries)).toEqual(good);
    expect(state.taskId).toBe(42);
    expect(state.planId).toBe(5);

    // Foreign session: rejected, state untouched.
    const other = createCoordinationContext("sess-2", WS_A);
    expect(restoreRetainedContext(other, entries)).toBeNull();
    expect(other.taskId).toBeNull();

    // Foreign workspace: rejected even for the owning session id.
    const wrongWs = createCoordinationContext("sess-1", WS_B);
    expect(restoreRetainedContext(wrongWs, entries)).toBeNull();
    expect(wrongWs.taskId).toBeNull();

    // A malformed latest snapshot blocks fallback to the older valid one.
    const blocked = createCoordinationContext("sess-1", WS_A);
    expect(restoreRetainedContext(blocked, [...entries, entry({ nope: true })])).toBeNull();
    expect(blocked.taskId).toBeNull();

    // No matching entry at all.
    const empty = createCoordinationContext("sess-1", WS_A);
    expect(restoreRetainedContext(empty, [])).toBeNull();
    expect(restoreFromSessionManager(empty, {})).toBeNull();
  });

  it("session_before_compact persists ids only, writes nothing when unbound, and never throws", () => {
    const state = createCoordinationContext("sess-1", WS_A);
    const event = { type: "session_before_compact" as const };

    const appended: [string, unknown][] = [];
    handleSessionBeforeCompact(state, event, {
      appendEntry: (customType, data) => {
        appended.push([customType, data]);
      },
    });
    expect(appended).toEqual([]);

    noteTaskActivity(state, { taskId: 42, workspaceId: WS_A, planId: 5 });
    const result = handleSessionBeforeCompact(state, event, {
      appendEntry: (customType, data) => {
        appended.push([customType, data]);
      },
    });
    expect(result).toBeUndefined();
    expect(appended).toHaveLength(1);
    expect(appended[0]?.[0]).toBe(RETAINED_CONTEXT_CUSTOM_TYPE);
    expect(appended[0]?.[1]).toEqual({
      sessionId: "sess-1",
      workspaceId: WS_A,
      planId: 5,
      taskId: 42,
    });
    expect(Object.keys(appended[0]?.[1] as Record<string, unknown>).sort()).toEqual([
      "planId",
      "sessionId",
      "taskId",
      "workspaceId",
    ]);

    // A host without a working append handler must not break retention.
    expect(() =>
      handleSessionBeforeCompact(state, event, {
        appendEntry: () => {
          throw new Error("appendEntry handler not initialized");
        },
      }),
    ).not.toThrow();
    expect(state.taskId).toBe(42);
  });

  it("status handling records scalars only — never summary or error text", () => {
    const state = createCoordinationContext("sess-1", WS_A);
    const logger = vi.fn();
    handleCompactionStatus(
      state,
      { type: "auto_compaction_start", reason: "context-full", action: "context-full" },
      logger,
    );
    handleCompactionStatus(
      state,
      {
        type: "auto_compaction_end",
        action: "context-full",
        result: { summary: "SECRET-SUMMARY-TEXT", firstKeptEntryId: "e1" },
        aborted: false,
        willRetry: true,
        errorMessage: "SECRET-ERROR-TEXT",
      },
      logger,
    );
    handleCompactionStatus(state, { type: "manual_compaction_start", mode: "soft" }, logger);

    expect(state.statusEvents.map((s) => s.kind)).toEqual([
      "auto_start",
      "auto_end",
      "manual_start",
    ]);
    expect(state.statusEvents[1]).toEqual({
      kind: "auto_end",
      action: "context-full",
      aborted: false,
      willRetry: true,
      hasError: true,
    });
    expect(state.statusEvents[2]).toEqual({
      kind: "manual_start",
      mode: "soft",
      hasError: false,
    });
    const serialized = JSON.stringify(state.statusEvents) + JSON.stringify(logger.mock.calls);
    expect(serialized).not.toContain("SECRET-SUMMARY-TEXT");
    expect(serialized).not.toContain("SECRET-ERROR-TEXT");
    noteTaskActivity(state, { taskId: 42 });
    expect(snapshotRetainedContext(state)?.taskId).toBe(42);
  });
});

function makeRow(id: number, over: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    workspace_id: WS_A,
    plan_id: 5,
    title: `task-${id}`,
    state: "pending",
    assignee_agent_id: null,
    blocked_reason: null,
    blocked_next_action: null,
    evidence_link: null,
    evidence_ref_id: null,
    evidence_digest: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

describe("tool-service activity reporting", () => {
  it("reports successful task touches and stays silent on failure", async () => {
    const unused = async (): Promise<never> => {
      throw new Error("unused transport method");
    };
    const transport: TcTransport = {
      createTask: unused,
      listTasks: async () => ({ tasks: [] }),
      getTask: async (id) => {
        if (id === 404) throw new DaemonHttpError(404, "get task", "not found");
        return makeRow(id);
      },
      updateTask: async (id, body) => makeRow(id, { state: body.state ?? "pending" }),
      addDependency: unused,
      listDependencies: async () => ({ dependencies: [] }),
      getWorkspace: unused,
      listPlans: async () => ({ plans: [] }),
      getPlan: unused,
      listInbox: async () => ({ inbox: [] }),
      getInbox: unused,
    };
    const activities: TaskActivity[] = [];
    const tools = new TcTools(async () => transport, {
      onTaskActivity: (activity) => activities.push(activity),
    });

    await expect(tools.getTask(42)).resolves.toMatchObject({ id: 42 });
    await expect(tools.updateTask({ taskId: 42, state: "ready" })).resolves.toMatchObject({
      task: { id: 42 },
    });
    await expect(tools.getTask(404)).rejects.toBeInstanceOf(TcToolError);

    expect(activities).toEqual([
      { taskId: 42, workspaceId: WS_A, planId: 5 },
      { taskId: 42, workspaceId: WS_A, planId: 5 },
    ]);
  });
});

describe("fixture compaction cycle through the extension factory", () => {
  it("retains exact ids across compaction; omitted-id actions target the original task; session never re-registers", async () => {
    const workspace = await freshWorkspace("tc-ext-compact-");
    const daemon = await startDaemon(workspace, FAKE_WS);
    const fake = fakePi();
    extension(fake.pi, { heartbeatIntervalMs: 60_000 });
    const ctx = fakeCtx(workspace, "main", "sess-cx-1", fake.entries);
    await invokeHandler(fake, "session_start", {}, ctx);

    const record = getSessionRecord("sess-cx-1");
    expect(record).not.toBeNull();
    expect(record?.coordination.taskId).toBeNull();
    const registerBaseline = {
      agent: daemon.calls.agentRegister,
      session: daemon.calls.sessionRegister,
    };
    expect(registerBaseline.agent).toBeGreaterThan(0);

    // Bind through an explicit tool call.
    const got = await execTool(fake, "tc_task_get", { task_id: 42 });
    expect((got.details?.["task"] as TaskRow).id).toBe(42);
    expect(record?.coordination).toMatchObject({
      sessionId: "sess-cx-1",
      workspaceId: FAKE_WS,
      planId: 5,
      taskId: 42,
    });
    expect(daemon.calls.taskGetIds).toEqual([42]);

    // Host compaction cycle: before-compact hook, then status events.
    await invokeHandler(
      fake,
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: {},
        branchEntries: [...fake.entries],
        customInstructions: undefined,
      },
      ctx,
    );
    expect(fake.entries).toHaveLength(1);
    expect(fake.entries[0]).toEqual({
      type: "custom",
      customType: RETAINED_CONTEXT_CUSTOM_TYPE,
      data: {
        sessionId: "sess-cx-1",
        workspaceId: FAKE_WS,
        planId: 5,
        taskId: 42,
      },
    });
    expect(JSON.stringify(fake.entries)).not.toContain("summary");

    await invokeHandler(
      fake,
      "auto_compaction_start",
      { type: "auto_compaction_start", reason: "context-full", action: "context-full" },
      ctx,
    );
    await invokeHandler(
      fake,
      "auto_compaction_end",
      {
        type: "auto_compaction_end",
        action: "context-full",
        result: { summary: "SHOULD-NOT-BE-RETAINED", firstKeptEntryId: "e9" },
        aborted: false,
        willRetry: false,
      },
      ctx,
    );

    // Status handling: observed locally, no wake, no re-register, no daemon task calls.
    expect(fake.sent).toEqual([]);
    expect(daemon.calls.agentRegister).toBe(registerBaseline.agent);
    expect(daemon.calls.sessionRegister).toBe(registerBaseline.session);
    expect(record?.coordination.statusEvents.map((s) => s.kind)).toEqual([
      "auto_start",
      "auto_end",
    ]);
    expect(JSON.stringify(record?.coordination.statusEvents)).not.toContain(
      "SHOULD-NOT-BE-RETAINED",
    );
    expect(daemon.calls.taskGetIds).toEqual([42]);

    // The durable surface alone (fresh state, as after a process restart)
    // restores the exact ids.
    const revived = createCoordinationContext("sess-cx-1", FAKE_WS);
    expect(restoreRetainedContext(revived, fake.entries)?.taskId).toBe(42);

    // Post-compaction actions with omitted ids target the original task.
    await execTool(fake, "tc_task_get", {});
    expect(daemon.calls.taskGetIds).toEqual([42, 42]);
    await execTool(fake, "tc_task_done", {});
    expect(daemon.calls.taskPatchIds).toEqual([42]);
    expect(daemon.calls.taskPatchBodies[0]?.["state"]).toBe("done");

    // Explicit ids still win and rebind.
    await execTool(fake, "tc_task_get", { task_id: 7 });
    await execTool(fake, "tc_task_get", {});
    expect(daemon.calls.taskGetIds).toEqual([42, 42, 7, 7]);

    expect(daemon.calls.agentRegister).toBe(registerBaseline.agent);
    expect(daemon.calls.sessionRegister).toBe(registerBaseline.session);
    expect(fake.sent).toEqual([]);

    await shutdownSession(fake, ctx);
    expect(getSessionRecord("sess-cx-1")).toBeNull();
  });

  it("unbound session retains nothing, invents no id, and omitted-id calls fail without daemon calls", async () => {
    const workspace = await freshWorkspace("tc-ext-compact-unbound-");
    const daemon = await startDaemon(workspace, FAKE_WS);
    const fake = fakePi();
    extension(fake.pi, { heartbeatIntervalMs: 60_000 });
    const ctx = fakeCtx(workspace, "main", "sess-cx-unbound", fake.entries);
    await invokeHandler(fake, "session_start", {}, ctx);

    await invokeHandler(
      fake,
      "session_before_compact",
      { type: "session_before_compact", preparation: {}, branchEntries: [] },
      ctx,
    );
    expect(fake.entries).toEqual([]);

    await invokeHandler(
      fake,
      "auto_compaction_start",
      { type: "auto_compaction_start", reason: "threshold", action: "context-full" },
      ctx,
    );
    const record = getSessionRecord("sess-cx-unbound");
    expect(record?.coordination.taskId).toBeNull();
    expect(record?.coordination.statusEvents).toHaveLength(1);
    expect(fake.sent).toEqual([]);

    await expect(execTool(fake, "tc_task_get", {})).rejects.toThrowError(/task_id/);
    await expect(execTool(fake, "tc_task_done", {})).rejects.toThrowError(/task_id/);
    expect(daemon.calls.taskGetIds).toEqual([]);
    expect(daemon.calls.taskPatchIds).toEqual([]);

    await shutdownSession(fake, ctx);
    expect(getSessionRecord("sess-cx-unbound")).toBeNull();
  });

  it("retained context never crosses session or workspace boundaries", async () => {
    const wsDirA = await freshWorkspace("tc-ext-compact-a-");
    const wsDirB = await freshWorkspace("tc-ext-compact-b-");
    const daemonA = await startDaemon(wsDirA, WS_A);
    const daemonB = await startDaemon(wsDirB, WS_B);

    const fakeA = fakePi();
    const fakeB = fakePi();
    extension(fakeA.pi, { heartbeatIntervalMs: 60_000 });
    extension(fakeB.pi, { heartbeatIntervalMs: 60_000 });
    const ctxA = fakeCtx(wsDirA, "main", "sess-cx-a", fakeA.entries);
    const ctxB = fakeCtx(wsDirB, "sub", "sess-cx-b", fakeB.entries);
    await invokeHandler(fakeA, "session_start", {}, ctxA);
    await invokeHandler(fakeB, "session_start", {}, ctxB);

    await execTool(fakeA, "tc_task_get", { task_id: 42 });
    await execTool(fakeB, "tc_task_get", { task_id: 7 });
    expect(daemonA.calls.taskGetIds).toEqual([42]);
    expect(daemonB.calls.taskGetIds).toEqual([7]);

    // Compaction on A persists only into A's entry listing.
    await invokeHandler(
      fakeA,
      "session_before_compact",
      { type: "session_before_compact", preparation: {}, branchEntries: [] },
      ctxA,
    );
    expect(fakeA.entries).toHaveLength(1);
    expect(fakeB.entries).toEqual([]);

    // A's handler ignores an event addressed to B's session.
    await invokeHandler(
      fakeA,
      "session_before_compact",
      { type: "session_before_compact", preparation: {}, branchEntries: [] },
      ctxB,
    );
    expect(fakeA.entries).toHaveLength(1);
    expect(fakeB.entries).toEqual([]);

    // Omitted-id actions stay on each session's own task/workspace.
    await execTool(fakeA, "tc_task_get", {});
    await execTool(fakeB, "tc_task_get", {});
    expect(daemonA.calls.taskGetIds).toEqual([42, 42]);
    expect(daemonB.calls.taskGetIds).toEqual([7, 7]);

    // Even handed A's entries directly, B's state refuses them.
    const recordB = getSessionRecord("sess-cx-b");
    expect(recordB).not.toBeNull();
    expect(restoreRetainedContext(recordB!.coordination, fakeA.entries)).toBeNull();
    expect(recordB?.coordination.taskId).toBe(7);
    expect(recordB?.coordination.workspaceId).toBe(WS_B);

    await shutdownSession(fakeA, ctxA);
    await shutdownSession(fakeB, ctxB);
    expect(getSessionRecord("sess-cx-a")).toBeNull();
    expect(getSessionRecord("sess-cx-b")).toBeNull();
  });
});
