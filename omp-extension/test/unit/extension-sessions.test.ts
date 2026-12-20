import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension, { getSessionRecord } from "../../index.js";
import type {
  ExtensionAPILike,
  ExtensionContextLike,
  ToolDefinitionLike,
} from "../../src/types.js";
import { FAKE_WS, startFakeDaemon, type FakeDaemon } from "../helpers/fakeDaemon.js";

// Two sessions share this module's state in a real OMP process (child
// sessions reuse the imported factory with fresh pi bindings). These
// tests drive two factory invocations against one fake daemon and
// prove a child session's lifecycle never disturbs the main session's
// inbox job or tool binding, while main supersession stops only the
// superseded main's job.

type Handler = (event: unknown, ctx: ExtensionContextLike) => Promise<void> | void;

interface FakePi {
  pi: ExtensionAPILike;
  handlers: Map<string, Handler>;
  tools: Map<string, ToolDefinitionLike>;
  sent: { text: string; attribution?: string }[];
}

function fakePi(): FakePi {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, ToolDefinitionLike>();
  const sent: { text: string; attribution?: string }[] = [];
  const pi: ExtensionAPILike = {
    on: (event, handler) => {
      handlers.set(event, handler as Handler);
    },
    registerTool: (def) => {
      tools.set(def.name, def);
    },
    sendUserMessage: async (text, options) => {
      sent.push({ text, attribution: options?.attribution });
    },
  };
  return { pi, handlers, tools, sent };
}

function fakeCtx(workspace: string, kind: string, sessionId: string): ExtensionContextLike {
  return {
    cwd: workspace,
    agent: { kind },
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: () => undefined },
  };
}

function inboxEnv(seq: number, eventId: string, message: string, target: string) {
  return {
    seq,
    event_id: eventId,
    kind: "inbox:insert",
    payload: {
      id: seq,
      workspace_id: FAKE_WS,
      target_agent_id: target,
      target_session_id: null,
      message,
      dedup_key: `k-${eventId}`,
      status: "pending",
    },
  };
}

let daemon: FakeDaemon | null = null;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

async function freshWorkspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "tc-ext-sessions-"));
}

function pollCountFor(sessionId: string): number {
  return (daemon?.calls.pollBodies ?? []).filter((b) => b["session_id"] === sessionId).length;
}

async function startSession(fake: FakePi, ctx: ExtensionContextLike): Promise<void> {
  const handler = fake.handlers.get("session_start");
  if (handler === undefined) throw new Error("no session_start handler registered");
  await handler({}, ctx);
}

async function shutdownSession(fake: FakePi, ctx: ExtensionContextLike): Promise<void> {
  const handler = fake.handlers.get("session_shutdown");
  if (handler === undefined) throw new Error("no session_shutdown handler registered");
  await handler({}, ctx);
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function tickTurns(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("per-session records across main/child lifecycles", () => {
  it("child start and shutdown never stop the main job or break main tools", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });
    const main = fakePi();
    extension(main.pi);
    const mainCtx = fakeCtx(dir, "main", "sess-main-1");
    await startSession(main, mainCtx);

    const mainRecord = getSessionRecord("sess-main-1");
    expect(mainRecord?.binding.role).toBe("main");
    expect(mainRecord?.job).not.toBeNull();

    daemon.enqueuePollBatch([inboxEnv(1, "e1", "hello main", "sess-main-1")]);
    await vi.waitFor(() => expect(main.sent).toEqual([{ text: "hello main", attribution: "agent" }]), {
      timeout: 5_000,
      interval: 10,
    });

    // Child session in the same module/process.
    const child = fakePi();
    extension(child.pi);
    const childCtx = fakeCtx(dir, "sub", "sess-child-1");
    const pollsBeforeChild = pollCountFor("sess-main-1");
    await startSession(child, childCtx);
    expect(getSessionRecord("sess-child-1")?.binding.role).toBe("subagent");
    expect(getSessionRecord("sess-child-1")?.job).toBeNull();
    // Main still polling after the child started.
    await vi.waitFor(() => expect(pollCountFor("sess-main-1")).toBeGreaterThan(pollsBeforeChild), {
      timeout: 5_000,
      interval: 10,
    });
    // Child never polls (its job was never started).
    expect(pollCountFor("sess-child-1")).toBe(0);

    daemon.enqueuePollBatch([inboxEnv(2, "e2", "after child start", "sess-main-1")]);
    await vi.waitFor(() => expect(main.sent.map((s) => s.text)).toContain("after child start"), {
      timeout: 5_000,
      interval: 10,
    });

    // Child shutdown: only the child's record goes away.
    await shutdownSession(child, childCtx);
    expect(getSessionRecord("sess-child-1")).toBeNull();
    expect(getSessionRecord("sess-main-1")).not.toBeNull();
    const pollsAfterChildDown = pollCountFor("sess-main-1");
    await vi.waitFor(
      () => expect(pollCountFor("sess-main-1")).toBeGreaterThan(pollsAfterChildDown),
      { timeout: 5_000, interval: 10 },
    );

    daemon.enqueuePollBatch([inboxEnv(3, "e3", "after child shutdown", "sess-main-1")]);
    await vi.waitFor(
      () => expect(main.sent.map((s) => s.text)).toContain("after child shutdown"),
      { timeout: 5_000, interval: 10 },
    );

    // Main tools still resolve the main binding after the child lifecycle.
    const listTool = main.tools.get("tc_task_list");
    expect(listTool).toBeDefined();
    const result = await listTool!.execute("call-1", {});
    expect(JSON.stringify(result)).toContain('"tasks":[]');

    // Main shutdown stops only the main job, promptly.
    const jobDone = mainRecord!.job!.done;
    await shutdownSession(main, mainCtx);
    expect(getSessionRecord("sess-main-1")).toBeNull();
    await jobDone;
    // Let any already-sent poll land server-side (the fake counts on
    // body receipt, which can lag the client abort by a few ms).
    await delay(50);
    const pollsAtStop = pollCountFor("sess-main-1");
    await tickTurns();
    expect(pollCountFor("sess-main-1")).toBe(pollsAtStop);
  }, 30_000);

  it("main supersession stops the old main job only; the new main forwards", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });

    const first = fakePi();
    extension(first.pi);
    const firstCtx = fakeCtx(dir, "main", "sess-sup-a");
    await startSession(first, firstCtx);
    const firstRecord = getSessionRecord("sess-sup-a");
    expect(firstRecord?.job).not.toBeNull();
    const firstDone = firstRecord!.job!.done;

    daemon.enqueuePollBatch([inboxEnv(1, "s1", "for first main", "sess-sup-a")]);
    await vi.waitFor(() => expect(first.sent.map((s) => s.text)).toContain("for first main"), {
      timeout: 5_000,
      interval: 10,
    });

    // A new main session supersedes the first in the same process.
    const second = fakePi();
    extension(second.pi);
    const secondCtx = fakeCtx(dir, "main", "sess-sup-b");
    await startSession(second, secondCtx);
    expect(getSessionRecord("sess-sup-b")?.job).not.toBeNull();
    // Old main's job was stopped by the supersession, and settles.
    expect(getSessionRecord("sess-sup-a")?.job).toBeNull();
    await firstDone;
    await delay(50);
    const firstPollsAtStop = pollCountFor("sess-sup-a");
    await tickTurns();
    expect(pollCountFor("sess-sup-a")).toBe(firstPollsAtStop);

    // The new main forwards; the superseded pi receives nothing more.
    daemon.enqueuePollBatch([inboxEnv(2, "s2", "for second main", "sess-sup-b")]);
    await vi.waitFor(
      () => expect(second.sent).toEqual([{ text: "for second main", attribution: "agent" }]),
      { timeout: 5_000, interval: 10 },
    );
    expect(first.sent.map((s) => s.text)).toEqual(["for first main"]);

    await shutdownSession(second, secondCtx);
    expect(getSessionRecord("sess-sup-b")).toBeNull();
  }, 30_000);
});

/** Mutable-id/kind ctx: one live pi whose session switches in-process. */
function mutableCtx(workspace: string, kind: string, sessionId: string) {
  const state = { kind, sessionId };
  const ctx: ExtensionContextLike = {
    cwd: workspace,
    agent: { kind },
    sessionManager: { getSessionId: () => state.sessionId },
    ui: { notify: () => undefined },
  };
  return {
    ctx,
    setSession(id: string, nextKind?: string): void {
      state.sessionId = id;
      if (nextKind !== undefined) {
        state.kind = nextKind;
        ctx.agent = { kind: nextKind };
      }
    },
  };
}

async function switchSession(
  fake: FakePi,
  ctx: ExtensionContextLike,
  reason = "new",
): Promise<void> {
  const handler = fake.handlers.get("session_switch");
  if (handler === undefined) throw new Error("no session_switch handler registered");
  await handler({ type: "session_switch", reason }, ctx);
}

describe("session_switch rebinding (in-process switch, no factory re-invoke)", () => {
  it("main A -> switch main B: A drained+offline, B registered/beating/polling, tools bind B", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });
    const main = fakePi();
    extension(main.pi, { heartbeatIntervalMs: 50 });
    const live = mutableCtx(dir, "main", "sess-sw-a");
    await startSession(main, live.ctx);
    expect(getSessionRecord("sess-sw-a")?.job).not.toBeNull();
    const aDone = getSessionRecord("sess-sw-a")!.job!.done;

    daemon.enqueuePollBatch([inboxEnv(1, "sw1", "for A", "sess-sw-a")]);
    await vi.waitFor(() => expect(main.sent.map((s) => s.text)).toContain("for A"), {
      timeout: 5_000,
      interval: 10,
    });

    // Host switches this same pi to a new main session (no new factory).
    live.setSession("sess-sw-b");
    await switchSession(main, live.ctx);

    expect(getSessionRecord("sess-sw-b")?.binding.role).toBe("main");
    expect(getSessionRecord("sess-sw-b")?.job).not.toBeNull();
    expect(getSessionRecord("sess-sw-a")).toBeNull();
    await aDone;
    // B registered under the NEW id; A recorded offline.
    expect(
      (daemon.calls.agentBodies as Array<Record<string, unknown>>).some(
        (b) => b["session_id"] === "sess-sw-b",
      ),
    ).toBe(true);
    expect(
      (daemon.calls.shutdownBodies as Array<Record<string, unknown>>).some(
        (b) => b["session_id"] === "sess-sw-a" && b["status"] === "offline",
      ),
    ).toBe(true);
    // B beats its own row.
    await vi.waitFor(
      () =>
        expect(
          (daemon!.calls.heartbeatBodies as Array<Record<string, unknown>>).some(
            (b) => b["session_id"] === "sess-sw-b",
          ),
        ).toBe(true),
      { timeout: 5_000, interval: 10 },
    );
    // B's inbox job polls as B, forwards, and A never polls again.
    await delay(50);
    const aPollsAtStop = pollCountFor("sess-sw-a");
    daemon.enqueuePollBatch([inboxEnv(2, "sw2", "for B", "sess-sw-b")]);
    await vi.waitFor(() => expect(main.sent.map((s) => s.text)).toContain("for B"), {
      timeout: 5_000,
      interval: 10,
    });
    await tickTurns();
    expect(pollCountFor("sess-sw-a")).toBe(aPollsAtStop);
    expect(pollCountFor("sess-sw-b")).toBeGreaterThan(0);

    // Tools resolve the NEW session's binding.
    const listTool = main.tools.get("tc_task_list");
    const result = await listTool!.execute("call-sw", {});
    expect(JSON.stringify(result)).toContain('"tasks":[]');

    await shutdownSession(main, live.ctx);
    expect(getSessionRecord("sess-sw-b")).toBeNull();
  }, 30_000);

  it("switch main -> subagent kind: B beats own row, starts no inbox job, A offline", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });
    const main = fakePi();
    extension(main.pi, { heartbeatIntervalMs: 50 });
    const live = mutableCtx(dir, "main", "sess-sw2-a");
    await startSession(main, live.ctx);
    expect(getSessionRecord("sess-sw2-a")?.job).not.toBeNull();

    live.setSession("sess-sw2-b", "sub");
    await switchSession(main, live.ctx);

    const recordB = getSessionRecord("sess-sw2-b");
    expect(recordB?.binding.role).toBe("subagent");
    expect(recordB?.job).toBeNull();
    expect(getSessionRecord("sess-sw2-a")).toBeNull();
    expect(
      (daemon.calls.shutdownBodies as Array<Record<string, unknown>>).some(
        (b) => b["session_id"] === "sess-sw2-a" && b["status"] === "offline",
      ),
    ).toBe(true);
    await vi.waitFor(
      () =>
        expect(
          (daemon!.calls.heartbeatBodies as Array<Record<string, unknown>>).some(
            (b) => b["session_id"] === "sess-sw2-b",
          ),
        ).toBe(true),
      { timeout: 5_000, interval: 10 },
    );
    await delay(80);
    expect(pollCountFor("sess-sw2-b")).toBe(0);

    await shutdownSession(main, live.ctx);
    expect(getSessionRecord("sess-sw2-b")).toBeNull();
  }, 30_000);

  it("rapid double switch settles on the final session only", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });
    const main = fakePi();
    const live = mutableCtx(dir, "main", "sess-sw3-a");
    extension(main.pi);
    await startSession(main, live.ctx);

    const handler = main.handlers.get("session_switch");
    expect(handler).toBeDefined();
    live.setSession("sess-sw3-b");
    const first = handler!({}, live.ctx);
    live.setSession("sess-sw3-c");
    const second = handler!({}, live.ctx);
    await Promise.all([first, second]);

    expect(getSessionRecord("sess-sw3-c")?.binding.role).toBe("main");
    expect(getSessionRecord("sess-sw3-c")?.job).not.toBeNull();
    expect(getSessionRecord("sess-sw3-a")).toBeNull();
    expect(getSessionRecord("sess-sw3-b")).toBeNull();

    await shutdownSession(main, live.ctx);
  }, 30_000);

  it("switch events that change nothing are honest no-ops", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });
    const main = fakePi();
    const live = mutableCtx(dir, "main", "sess-sw4-a");
    extension(main.pi);
    await startSession(main, live.ctx);
    const registersAtStart = daemon.calls.agentRegister;

    // Switch to the already-bound session: no re-register.
    await switchSession(main, live.ctx);
    expect(daemon.calls.agentRegister).toBe(registersAtStart);
    expect(getSessionRecord("sess-sw4-a")).not.toBeNull();

    // Switch naming a session another factory already bound: no steal.
    const other = fakePi();
    extension(other.pi);
    const otherCtx = fakeCtx(dir, "main", "sess-sw4-b");
    await startSession(other, otherCtx);
    const registersBeforeForeign = daemon.calls.agentRegister;
    live.setSession("sess-sw4-b");
    await switchSession(main, live.ctx);
    expect(daemon.calls.agentRegister).toBe(registersBeforeForeign);
    expect(getSessionRecord("sess-sw4-b")?.binding.role).toBe("main");
    expect(getSessionRecord("sess-sw4-a")).not.toBeNull();

    live.setSession("sess-sw4-a");
    await shutdownSession(main, live.ctx);
    await shutdownSession(other, otherCtx);
  }, 30_000);
});
