import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension, { getSessionRecord } from "../../index.js";
import {
  abortError,
  DaemonUnreachableError,
  type AgentRow,
} from "../../src/daemon/client.js";
import {
  startSessionHeartbeat,
  teardownSessionLifecycle,
  type HeartbeatBindingLike,
  type LifecycleTransportLike,
} from "../../src/session/lifecycle.js";
import type {
  ExtensionAPILike,
  ExtensionContextLike,
  ToolDefinitionLike,
} from "../../src/types.js";
import { startFakeDaemon, type FakeDaemon } from "../helpers/fakeDaemon.js";

// ---------------------------------------------------------------------------
// Fake transport (no daemon): records every lifecycle write by identity.

interface BeatCall {
  sessionId: string;
  agentId?: string;
}
interface ShutdownCall {
  sessionId: string;
  agentId?: string;
  status: string;
}

class FakeTransport implements LifecycleTransportLike {
  beats: BeatCall[] = [];
  shutdowns: ShutdownCall[] = [];
  unregisters: string[] = [];
  /** Ordered lifecycle events across beats/writes (drain-before-write assertions). */
  events: string[] = [];
  beatError: Error | null = null;
  shutdownError: Error | null = null;
  unregisterError: Error | null = null;
  /** When set, each beat stays in flight this long (abort-aware). */
  beatDelayMs = 0;
  /**
   * When true, shutdownAgent never settles until releaseShutdowns()
   * — deliberately ignoring signal/timeout, simulating a wedged
   * client; the lifecycle deadline race must bound it anyway.
   */
  shutdownHang = false;
  private shutdownResolvers: Array<() => void> = [];

  releaseShutdowns(): void {
    for (const resolve of this.shutdownResolvers.splice(0)) resolve();
  }

  async heartbeatAgent(
    input: { sessionId: string; agentId?: string },
    opts?: { signal?: AbortSignal },
  ): Promise<AgentRow> {
    this.beats.push({ ...input });
    this.events.push(`beat:${input.sessionId}`);
    if (this.beatDelayMs > 0) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, this.beatDelayMs);
      opts?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          this.events.push(`beat-aborted:${input.sessionId}`);
          reject(abortError());
        },
        { once: true },
      );
      await promise;
    }
    if (this.beatError !== null) throw this.beatError;
    return { session_id: input.sessionId, agent_id: input.agentId ?? input.sessionId, status: "online" };
  }

  async shutdownAgent(input: {
    sessionId: string;
    agentId?: string;
    status: string;
  }): Promise<AgentRow> {
    this.shutdowns.push({ ...input });
    this.events.push(`shutdown:${input.sessionId}`);
    if (this.shutdownError !== null) throw this.shutdownError;
    if (this.shutdownHang) {
      await new Promise<void>((resolve) => {
        this.shutdownResolvers.push(resolve);
      });
    }
    return { session_id: input.sessionId, agent_id: input.agentId ?? input.sessionId, status: input.status };
  }

  async unregisterSession(input: { sessionId: string }): Promise<Record<string, unknown>> {
    this.unregisters.push(input.sessionId);
    this.events.push(`unregister:${input.sessionId}`);
    if (this.unregisterError !== null) throw this.unregisterError;
    return { session_id: input.sessionId, registered: false };
  }

  beatsFor(sessionId: string): number {
    return this.beats.filter((b) => b.sessionId === sessionId).length;
  }
}

function fakeBinding(
  sessionId: string,
  transport: FakeTransport,
  agentId: string = sessionId,
): HeartbeatBindingLike {
  return { sessionId, agentId: () => agentId, getClient: async () => transport };
}

interface FakeInboxJob {
  cancelCalls: number;
  cancel: () => void;
  done: Promise<unknown>;
}

function fakeInboxJob(): FakeInboxJob {
  const job: FakeInboxJob = {
    cancelCalls: 0,
    cancel: () => {
      job.cancelCalls++;
    },
    done: Promise.resolve({ polls: 0 }),
  };
  return job;
}

// ---------------------------------------------------------------------------
// Unit level: fake timers, exact cadence/identity/teardown semantics.

describe("session heartbeat loop (fake timers)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("beats immediately then once per interval, carrying session_id + agent_id", async () => {
    const transport = new FakeTransport();
    const loop = startSessionHeartbeat(fakeBinding("sess-1", transport, "agent-1"), {
      intervalMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.beats).toEqual([{ sessionId: "sess-1", agentId: "agent-1" }]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.beatsFor("sess-1")).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport.beatsFor("sess-1")).toBe(4);
    expect(loop.stats()).toEqual({ attempts: 4, succeeded: 4, failures: 0 });

    loop.cancel();
    await loop.done;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.beatsFor("sess-1")).toBe(4);
  });

  it("main and subagent loops each beat only their own identity", async () => {
    const transport = new FakeTransport();
    const main = startSessionHeartbeat(fakeBinding("sess-main", transport), { intervalMs: 1_000 });
    const child = startSessionHeartbeat(fakeBinding("sess-child", transport), { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(transport.beatsFor("sess-main")).toBe(4);
    expect(transport.beatsFor("sess-child")).toBe(4);
    expect(transport.beats.every((b) => b.agentId === b.sessionId)).toBe(true);
    main.cancel();
    child.cancel();
    await Promise.all([main.done, child.done]);
  });

  it("survives a failed beat: counted, logged, next interval retries", async () => {
    const transport = new FakeTransport();
    transport.beatError = new Error("daemon heartbeat failed: HTTP 502 upstream");
    const logs: string[] = [];
    const loop = startSessionHeartbeat(fakeBinding("sess-flaky", transport), {
      intervalMs: 1_000,
      logger: (m) => logs.push(m),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(loop.stats()).toEqual({ attempts: 2, succeeded: 0, failures: 2 });
    expect(logs.some((l) => l.includes("beat failed"))).toBe(true);

    transport.beatError = null;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(loop.stats()).toEqual({ attempts: 3, succeeded: 1, failures: 2 });
    loop.cancel();
    await loop.done;
  });

  it("replacement: drained loop never beats again; successor is a single loop", async () => {
    const transport = new FakeTransport();
    const binding = fakeBinding("sess-rebind", transport);
    const first = startSessionHeartbeat(binding, { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.beatsFor("sess-rebind")).toBe(2);

    // Same-session rebind drains the old loop without an offline write.
    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-rebind",
      agentId: "sess-rebind",
      lifecycle: first,
      inboxJob: null,
      transport,
      sendOffline: false,
    });
    expect(outcome.kind).toBe("drained-only");
    expect(transport.shutdowns).toEqual([]);

    const second = startSessionHeartbeat(binding, { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.beatsFor("sess-rebind")).toBe(3);
    await vi.advanceTimersByTimeAsync(2_000);
    // Exactly one new beat per interval from the successor — no duplicates.
    expect(transport.beatsFor("sess-rebind")).toBe(5);
    second.cancel();
    await second.done;
  });
});

describe("session teardown (fake transport)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clean shutdown sends explicit offline + session_id exactly once, after drain", async () => {
    const transport = new FakeTransport();
    const loop = startSessionHeartbeat(fakeBinding("sess-main", transport), { intervalMs: 1_000 });
    const job = fakeInboxJob();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.beatsFor("sess-main")).toBe(1);

    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-main",
      agentId: "sess-main",
      lifecycle: loop,
      inboxJob: job,
      transport,
      sendOffline: true,
    });
    expect(outcome).toEqual({ kind: "offline", sessionId: "sess-main", agentId: "sess-main" });
    expect(transport.shutdowns).toEqual([
      { sessionId: "sess-main", agentId: "sess-main", status: "offline" },
    ]);
    expect(transport.unregisters).toEqual([]);
    expect(job.cancelCalls).toBe(1);
    await loop.done;

    // Post-disposal: zero further beats however far time advances.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.beatsFor("sess-main")).toBe(1);
    expect(transport.shutdowns).toHaveLength(1);
  });

  it("child teardown leaves the main loop beating (per-session isolation)", async () => {
    const transport = new FakeTransport();
    const main = startSessionHeartbeat(fakeBinding("sess-main", transport), { intervalMs: 1_000 });
    const child = startSessionHeartbeat(fakeBinding("sess-child", transport), { intervalMs: 1_000 });
    const childJob = fakeInboxJob();
    await vi.advanceTimersByTimeAsync(1_000);
    const mainBeatsAtChildDown = transport.beatsFor("sess-main");
    const childBeatsAtChildDown = transport.beatsFor("sess-child");

    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-child",
      agentId: "sess-child",
      lifecycle: child,
      inboxJob: childJob,
      transport,
      sendOffline: true,
    });
    expect(outcome.kind).toBe("offline");
    // Only the child's identity was written offline.
    expect(transport.shutdowns).toEqual([
      { sessionId: "sess-child", agentId: "sess-child", status: "offline" },
    ]);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(transport.beatsFor("sess-child")).toBe(childBeatsAtChildDown);
    expect(transport.beatsFor("sess-main")).toBeGreaterThan(mainBeatsAtChildDown + 2);
    await child.done;
    main.cancel();
    await main.done;
  });

  it("shutdown-write failure falls back to local unregister only", async () => {
    const transport = new FakeTransport();
    transport.shutdownError = new Error("daemon shutdown agent failed: HTTP 502 upstream");
    const loop = startSessionHeartbeat(fakeBinding("sess-fb", transport), { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);

    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-fb",
      agentId: "sess-fb",
      lifecycle: loop,
      inboxJob: null,
      transport,
      sendOffline: true,
    });
    expect(outcome.kind).toBe("local-unregister");
    if (outcome.kind === "local-unregister") {
      expect(outcome.cause).toContain("HTTP 502");
    }
    expect(transport.shutdowns).toEqual([
      { sessionId: "sess-fb", agentId: "sess-fb", status: "offline" },
    ]);
    expect(transport.unregisters).toEqual(["sess-fb"]);
  });

  it("daemon-unreachable shutdown fabricates no offline status", async () => {
    const transport = new FakeTransport();
    transport.shutdownError = new DaemonUnreachableError("shutdown agent", new Error("ECONNREFUSED"));
    transport.unregisterError = new DaemonUnreachableError("unregister session", new Error("ECONNREFUSED"));
    const logs: string[] = [];
    const loop = startSessionHeartbeat(fakeBinding("sess-dead", transport), { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);

    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-dead",
      agentId: "sess-dead",
      lifecycle: loop,
      inboxJob: fakeInboxJob(),
      transport,
      sendOffline: true,
      logger: (m) => logs.push(m),
    });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.cause).toContain("ECONNREFUSED");
    }
    // Honest log: unreachable recorded, no persisted offline claimed.
    expect(logs.some((l) => l.includes("UNREACHABLE") && l.includes("no offline"))).toBe(true);
    // Loops still drained locally even though writes failed.
    await loop.done;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.beatsFor("sess-dead")).toBe(1);
  });

  it("no connected client at shutdown reports unreachable without writing", async () => {
    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-noclient",
      agentId: "sess-noclient",
      lifecycle: null,
      inboxJob: null,
      transport: null,
      sendOffline: true,
    });
    expect(outcome.kind).toBe("unreachable");
  });

  it("teardown aborts and drains an in-flight beat before the offline write", async () => {
    const transport = new FakeTransport();
    transport.beatDelayMs = 500;
    const loop = startSessionHeartbeat(fakeBinding("sess-slow", transport), { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.stats().attempts).toBe(1);
    expect(loop.stats().succeeded).toBe(0);

    const outcomePromise = teardownSessionLifecycle({
      sessionId: "sess-slow",
      agentId: "sess-slow",
      lifecycle: loop,
      inboxJob: null,
      transport,
      sendOffline: true,
    });
    const outcome = await outcomePromise;
    expect(outcome.kind).toBe("offline");
    await loop.done;
    // The aborted beat never counted as succeeded and never repeated.
    expect(loop.stats()).toEqual({ attempts: 1, succeeded: 0, failures: 0 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.beatsFor("sess-slow")).toBe(1);
    expect(transport.shutdowns).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Drain-before-write ordering + teardown-budget bounds.

describe("drain-before-write ordering (fake timers)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("offline write is issued only after cancel, in-flight abort, and loop settle", async () => {
    const transport = new FakeTransport();
    transport.beatDelayMs = 500;
    const loop = startSessionHeartbeat(fakeBinding("sess-ord", transport), { intervalMs: 1_000 });
    const order = transport.events;
    loop.done.then(() => order.push("loop-done"));
    const job: FakeInboxJob = {
      cancelCalls: 0,
      cancel: () => {
        job.cancelCalls++;
        order.push("job-cancel");
      },
      done: Promise.resolve({ polls: 0 }),
    };
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["beat:sess-ord"]);

    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-ord",
      agentId: "sess-ord",
      lifecycle: loop,
      inboxJob: job,
      transport,
      sendOffline: true,
    });
    expect(outcome.kind).toBe("offline");
    // Direct ordering assertion: every drain event precedes the write.
    const shutdownAt = order.indexOf("shutdown:sess-ord");
    expect(shutdownAt).toBeGreaterThan(order.indexOf("job-cancel"));
    expect(shutdownAt).toBeGreaterThan(order.indexOf("beat-aborted:sess-ord"));
    expect(shutdownAt).toBeGreaterThan(order.indexOf("loop-done"));
    expect(order.indexOf("loop-done")).toBeLessThan(shutdownAt);
    expect(job.cancelCalls).toBe(1);
  });
});

describe("teardown budget bounds (real short budgets)", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("hung primary write settles as unreachable inside the budget, with no fallback claim", async () => {
    const transport = new FakeTransport();
    transport.shutdownHang = true;
    const startedAt = Date.now();
    try {
      const outcome = await teardownSessionLifecycle({
        sessionId: "sess-hung",
        agentId: "sess-hung",
        lifecycle: null,
        inboxJob: fakeInboxJob(),
        transport,
        sendOffline: true,
        budgetMs: 600,
      });
      const elapsed = Date.now() - startedAt;
      expect(outcome.kind).toBe("unreachable");
      if (outcome.kind === "unreachable") {
        expect(outcome.cause).toContain("hung primary");
      }
      expect(transport.unregisters).toEqual([]);
      expect(elapsed).toBeLessThan(600);
    } finally {
      transport.releaseShutdowns();
    }
  }, 10_000);

  it("default budget bounds a hung primary below the host 2s handler budget", async () => {
    const transport = new FakeTransport();
    transport.shutdownHang = true;
    const startedAt = Date.now();
    try {
      const outcome = await teardownSessionLifecycle({
        sessionId: "sess-hung-default",
        agentId: "sess-hung-default",
        lifecycle: null,
        inboxJob: null,
        transport,
        sendOffline: true,
      });
      const elapsed = Date.now() - startedAt;
      expect(outcome.kind).toBe("unreachable");
      expect(elapsed).toBeLessThan(2_000);
      expect(transport.unregisters).toEqual([]);
    } finally {
      transport.releaseShutdowns();
    }
  }, 10_000);

  it("fast primary failure still reaches the unregister fallback inside budget", async () => {
    const transport = new FakeTransport();
    transport.shutdownError = new Error("daemon shutdown agent failed: HTTP 502 upstream");
    const startedAt = Date.now();
    const outcome = await teardownSessionLifecycle({
      sessionId: "sess-fastfail",
      agentId: "sess-fastfail",
      lifecycle: null,
      inboxJob: fakeInboxJob(),
      transport,
      sendOffline: true,
      budgetMs: 600,
    });
    const elapsed = Date.now() - startedAt;
    expect(outcome.kind).toBe("local-unregister");
    expect(transport.unregisters).toEqual(["sess-fastfail"]);
    expect(elapsed).toBeLessThan(600);
  });

  it("hung drain is bounded: loops cancelled, teardown proceeds to the offline write", async () => {
    const transport = new FakeTransport();
    const { promise: hungDone, resolve: releaseDone } = Promise.withResolvers<{ polls: number }>();
    const startedAt = Date.now();
    try {
      const outcome = await teardownSessionLifecycle({
        sessionId: "sess-drainhang",
        agentId: "sess-drainhang",
        lifecycle: null,
        inboxJob: { cancel: () => undefined, done: hungDone },
        transport,
        sendOffline: true,
        budgetMs: 400,
      });
      const elapsed = Date.now() - startedAt;
      expect(outcome.kind).toBe("offline");
      expect(transport.shutdowns).toEqual([
        { sessionId: "sess-drainhang", agentId: "sess-drainhang", status: "offline" },
      ]);
      // The drain slice (25% of 400ms) was spent waiting, not unbounded.
      expect(elapsed).toBeGreaterThanOrEqual(80);
      expect(elapsed).toBeLessThan(400);
    } finally {
      releaseDone({ polls: 0 });
    }
  }, 10_000);
});

// ---------------------------------------------------------------------------
// Index level: real timers (short scaled cadence) against the fake daemon,
// proving the factory wiring: per-session records, child isolation,
// replacement, fallback, and post-disposal silence. Real wall-clock time
// is deliberate here (and only here): the factory loops run on real
// setTimeout against a node:http daemon double, so fake timers cannot
// drive the socket I/O these wiring tests exercise; cadence is scaled
// to 40ms and conditions are awaited with vi.waitFor, not guessed sleeps.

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
  const piImpl = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerTool(definition: ToolDefinitionLike) {
      tools.set(definition.name, definition);
    },
    sendUserMessage: async (content: string, options?: { attribution?: string }) => {
      sent.push({ text: content, ...(options?.attribution !== undefined ? { attribution: options.attribution } : {}) });
    },
  };
  // Fixture boundary: one name-keyed handler registry stands in for all
  // ExtensionAPI overloads; stored handlers are invoked only with plain
  // event objects by these tests, so the cast is sound at this seam.
  const pi = piImpl as unknown as ExtensionAPILike;
  return { pi, handlers, tools, sent };
}

function fakeCtx(workspace: string, kind: string, sessionId: string): ExtensionContextLike {
  return {
    cwd: workspace,
    agent: { kind },
    sessionManager: { getSessionId: () => sessionId },
  };
}

let daemon: FakeDaemon | null = null;
const liveIds: string[] = [];

afterEach(async () => {
  for (const id of liveIds.splice(0)) {
    getSessionRecord(id)?.lifecycle?.cancel();
    getSessionRecord(id)?.job?.cancel();
  }
  await daemon?.close();
  daemon = null;
});

async function freshWorkspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "tc-ext-lifecycle-"));
}

async function drive(
  fake: FakePi,
  event: string,
  ctx: ExtensionContextLike,
): Promise<void> {
  const handler = fake.handlers.get(event);
  if (handler === undefined) throw new Error(`no ${event} handler registered`);
  await handler({}, ctx);
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function heartbeatsFor(sessionId: string): number {
  return (daemon?.calls.heartbeatBodies ?? []).filter((b) => b["session_id"] === sessionId).length;
}
function shutdownsFor(sessionId: string): Record<string, unknown>[] {
  return (daemon?.calls.shutdownBodies ?? []).filter((b) => b["session_id"] === sessionId);
}

describe("extension lifecycle wiring (fake daemon, scaled cadence)", () => {
  it("main+child both beat own rows; child shutdown leaves main loop and job running", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });
    const main = fakePi();
    extension(main.pi, { heartbeatIntervalMs: 40 });
    const mainCtx = fakeCtx(dir, "main", "lc-main-1");
    const child = fakePi();
    extension(child.pi, { heartbeatIntervalMs: 40 });
    const childCtx = fakeCtx(dir, "sub", "lc-child-1");
    liveIds.push("lc-main-1", "lc-child-1");

    await drive(main, "session_start", mainCtx);
    await drive(child, "session_start", childCtx);
    await vi.waitFor(() => expect(heartbeatsFor("lc-main-1")).toBeGreaterThanOrEqual(2), {
      timeout: 5_000,
      interval: 10,
    });
    await vi.waitFor(() => expect(heartbeatsFor("lc-child-1")).toBeGreaterThanOrEqual(2), {
      timeout: 5_000,
      interval: 10,
    });
    // Every beat carries the session's own identity.
    expect(
      (daemon?.calls.heartbeatBodies ?? [])
        .filter((b) => b["session_id"] === "lc-child-1")
        .every((b) => b["agent_id"] === "lc-child-1"),
    ).toBe(true);
    expect(getSessionRecord("lc-child-1")?.lifecycle).not.toBeNull();
    expect(getSessionRecord("lc-child-1")?.job).toBeNull();

    // Child shutdown: explicit offline for the child only.
    await drive(child, "session_shutdown", childCtx);
    expect(getSessionRecord("lc-child-1")).toBeNull();
    expect(shutdownsFor("lc-child-1")).toEqual([
      { session_id: "lc-child-1", agent_id: "lc-child-1", status: "offline" },
    ]);
    expect(shutdownsFor("lc-main-1")).toEqual([]);
    await delay(60);
    const childBeatsAtDown = heartbeatsFor("lc-child-1");
    const mainBeatsAtDown = heartbeatsFor("lc-main-1");
    await delay(160);
    expect(heartbeatsFor("lc-child-1")).toBe(childBeatsAtDown);
    expect(heartbeatsFor("lc-main-1")).toBeGreaterThan(mainBeatsAtDown + 1);

    // Main shutdown is also explicit-offline exactly once, and a
    // repeated shutdown handler call writes nothing more.
    await drive(main, "session_shutdown", mainCtx);
    await drive(main, "session_shutdown", mainCtx);
    expect(shutdownsFor("lc-main-1")).toEqual([
      { session_id: "lc-main-1", agent_id: "lc-main-1", status: "offline" },
    ]);
    expect(getSessionRecord("lc-main-1")).toBeNull();
    await delay(60);
    const mainBeatsAtStop = heartbeatsFor("lc-main-1");
    const pollsAtStop = (daemon?.calls.pollBodies ?? []).filter(
      (b) => b["session_id"] === "lc-main-1",
    ).length;
    await delay(160);
    expect(heartbeatsFor("lc-main-1")).toBe(mainBeatsAtStop);
    expect(
      (daemon?.calls.pollBodies ?? []).filter((b) => b["session_id"] === "lc-main-1").length,
    ).toBe(pollsAtStop);
  }, 30_000);

  it("supersession drains only the departing main (offline once); new main is the single loop", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });

    const first = fakePi();
    extension(first.pi, { heartbeatIntervalMs: 40 });
    const firstCtx = fakeCtx(dir, "main", "lc-sup-a");
    const second = fakePi();
    extension(second.pi, { heartbeatIntervalMs: 40 });
    const secondCtx = fakeCtx(dir, "main", "lc-sup-b");
    liveIds.push("lc-sup-a", "lc-sup-b");

    await drive(first, "session_start", firstCtx);
    await vi.waitFor(() => expect(heartbeatsFor("lc-sup-a")).toBeGreaterThanOrEqual(2), {
      timeout: 5_000,
      interval: 10,
    });

    await drive(second, "session_start", secondCtx);
    // Departing main: drained, heartbeat handle dropped, recorded offline once.
    expect(getSessionRecord("lc-sup-a")?.lifecycle).toBeNull();
    expect(getSessionRecord("lc-sup-a")?.job).toBeNull();
    expect(shutdownsFor("lc-sup-a")).toEqual([
      { session_id: "lc-sup-a", agent_id: "lc-sup-a", status: "offline" },
    ]);
    await delay(60);
    const aBeatsAtStop = heartbeatsFor("lc-sup-a");
    await delay(160);
    expect(heartbeatsFor("lc-sup-a")).toBe(aBeatsAtStop);
    expect(heartbeatsFor("lc-sup-b")).toBeGreaterThanOrEqual(2);
    expect(shutdownsFor("lc-sup-b")).toEqual([]);

    await drive(second, "session_shutdown", secondCtx);
    expect(shutdownsFor("lc-sup-b")).toHaveLength(1);
  }, 30_000);

  it("same-session restart drains the old loop with no offline write and one successor loop", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10 });
    liveIds.push("lc-restart-1");

    const first = fakePi();
    extension(first.pi, { heartbeatIntervalMs: 40 });
    const ctx1 = fakeCtx(dir, "main", "lc-restart-1");
    await drive(first, "session_start", ctx1);
    await vi.waitFor(() => expect(heartbeatsFor("lc-restart-1")).toBeGreaterThanOrEqual(2), {
      timeout: 5_000,
      interval: 10,
    });
    const firstRecord = getSessionRecord("lc-restart-1");
    const firstDone = firstRecord!.lifecycle!.done;

    const second = fakePi();
    extension(second.pi, { heartbeatIntervalMs: 40 });
    const ctx2 = fakeCtx(dir, "main", "lc-restart-1");
    await drive(second, "session_start", ctx2);
    await firstDone;
    // No offline write raced the re-registration of the same identity.
    expect(shutdownsFor("lc-restart-1")).toEqual([]);
    expect(getSessionRecord("lc-restart-1")?.lifecycle).not.toBeNull();
    expect(getSessionRecord("lc-restart-1")?.lifecycle).not.toBe(firstRecord!.lifecycle);

    await drive(second, "session_shutdown", ctx2);
    expect(shutdownsFor("lc-restart-1")).toHaveLength(1);
  }, 30_000);

  it("shutdown upstream failure falls back to sessions/unregister at the handler", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10, failShutdown: true });
    liveIds.push("lc-fallback-1");

    const main = fakePi();
    extension(main.pi, { heartbeatIntervalMs: 40 });
    const mainCtx = fakeCtx(dir, "main", "lc-fallback-1");
    await drive(main, "session_start", mainCtx);
    await vi.waitFor(() => expect(heartbeatsFor("lc-fallback-1")).toBeGreaterThanOrEqual(1), {
      timeout: 5_000,
      interval: 10,
    });

    await drive(main, "session_shutdown", mainCtx);
    expect(shutdownsFor("lc-fallback-1")).toEqual([
      { session_id: "lc-fallback-1", agent_id: "lc-fallback-1", status: "offline" },
    ]);
    expect(daemon?.calls.unregisterBodies).toEqual([{ session_id: "lc-fallback-1" }]);
    expect(getSessionRecord("lc-fallback-1")).toBeNull();
  }, 30_000);

  it("session_shutdown handler settles inside the host 2s budget against a wedged daemon write", async () => {
    const dir = await freshWorkspace();
    // Shutdown response delayed far beyond any budget slice; the
    // handler must still settle (host stops waiting at 2s).
    daemon = await startFakeDaemon(dir, { pollDelayMs: 10, shutdownDelayMs: 30_000 });
    liveIds.push("lc-wedged-1");

    const main = fakePi();
    extension(main.pi, { heartbeatIntervalMs: 40 });
    const mainCtx = fakeCtx(dir, "main", "lc-wedged-1");
    await drive(main, "session_start", mainCtx);
    await vi.waitFor(() => expect(heartbeatsFor("lc-wedged-1")).toBeGreaterThanOrEqual(1), {
      timeout: 5_000,
      interval: 10,
    });

    const startedAt = Date.now();
    await drive(main, "session_shutdown", mainCtx);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(2_000);
    expect(getSessionRecord("lc-wedged-1")).toBeNull();
    expect(shutdownsFor("lc-wedged-1")).toHaveLength(1);
  }, 30_000);
});
