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
