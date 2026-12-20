import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DaemonClient,
  DaemonHttpError,
  DaemonUnreachableError,
  abortError,
  isAbortError,
  type AckMessageResponse,
  type MessageEnvelope,
  type PollMessagesResponse,
} from "../../src/daemon/client.js";
import {
  actionableInboxMessage,
  runInboxLoop,
  startInboxJob,
  type InboxLoopStats,
  type InboxTransportLike,
} from "../../src/inbox/job.js";
import type { ExtensionAPILike, ExtensionContextLike } from "../../src/types.js";

const SESSION = "main-1";

function inboxEnv(
  seq: number,
  eventId: string,
  message: string,
  extra: Record<string, unknown> = {},
  kind = "inbox:insert",
): MessageEnvelope {
  return {
    seq,
    event_id: eventId,
    kind,
    payload: {
      id: 1,
      workspace_id: "ws-1",
      target_agent_id: null,
      target_session_id: null,
      message,
      dedup_key: `k-${eventId}`,
      status: "pending",
      ...extra,
    },
  };
}

class FakeTransport implements InboxTransportLike {
  readonly pollInputs: { sessionId: string; timeoutMs?: number }[] = [];
  readonly ackAttempts: string[] = [];
  /** Per-poll batches; exhausted polls answer empty timed_out. */
  batches: MessageEnvelope[][] = [];
  ackImpl: ((eventId: string, attempt: number) => Promise<AckMessageResponse>) | null = null;
  pollImpl:
    | ((call: number, signal?: AbortSignal) => Promise<PollMessagesResponse>)
    | null = null;
  onAck: ((eventId: string) => void) | null = null;

  async pollMessages(
    input: { sessionId: string; timeoutMs?: number },
    opts?: { signal?: AbortSignal },
  ): Promise<PollMessagesResponse> {
    this.pollInputs.push(input);
    if (this.pollImpl !== null) {
      return this.pollImpl(this.pollInputs.length, opts?.signal);
    }
    const batch = this.batches.shift() ?? [];
    return { messages: batch, timed_out: batch.length === 0 };
  }

  async ackMessage(eventId: string, _opts?: { signal?: AbortSignal }): Promise<AckMessageResponse> {
    this.ackAttempts.push(eventId);
    this.onAck?.(eventId);
    if (this.ackImpl !== null) {
      return this.ackImpl(eventId, this.ackAttempts.length);
    }
    return { event_id: eventId, seq: 0, state: "acked" };
  }
}

interface LoopRun {
  stats: InboxLoopStats;
  forwarded: string[];
  order: string[];
}

async function runLoop(
  transport: FakeTransport,
  opts: {
    maxPolls?: number;
    isCurrentMain?: () => boolean;
    getSessionId?: () => string;
    getTransport?: () => Promise<InboxTransportLike>;
    forwardImpl?: (text: string, call: number) => Promise<void>;
    dedupCapacity?: number;
  } = {},
): Promise<LoopRun> {
  const forwarded: string[] = [];
  const order: string[] = [];
  transport.onAck = (eventId) => {
    order.push(`ack:${eventId}`);
  };
  const stats = await runInboxLoop({
    getTransport: opts.getTransport ?? (async () => transport),
    getSessionId: opts.getSessionId ?? (() => SESSION),
    isCurrentMain: opts.isCurrentMain ?? (() => true),
    forward: async (text) => {
      forwarded.push(text);
      order.push(`forward:${text}`);
      if (opts.forwardImpl !== undefined) {
        await opts.forwardImpl(text, forwarded.length);
      }
    },
    signal: new AbortController().signal,
    retryDelayMs: 1,
    maxPolls: opts.maxPolls ?? 10,
    ...(opts.dedupCapacity === undefined ? {} : { dedupCapacity: opts.dedupCapacity }),
  });
  return { stats, forwarded, order };
}

describe("actionableInboxMessage", () => {
  it("accepts pending inbox insert/update and returns the text verbatim", () => {
    expect(actionableInboxMessage(inboxEnv(1, "e1", "  padded text  "), SESSION)).toBe(
      "  padded text  ",
    );
    expect(
      actionableInboxMessage(inboxEnv(2, "e2", "hi", {}, "inbox:update"), SESSION),
    ).toBe("hi");
  });

  it("rejects non-inbox kinds, deletes, non-pending, blank, and other-target rows", () => {
    const cases: MessageEnvelope[] = [
      inboxEnv(1, "e1", "x", {}, "tasks:update"),
      inboxEnv(2, "e2", "x", {}, "agents:update"),
      inboxEnv(3, "e3", "x", {}, "questions:update"),
      inboxEnv(4, "e4", "x", {}, "events:insert"),
      inboxEnv(5, "e5", "x", {}, "inbox:delete"),
      inboxEnv(6, "e6", "x", { status: "delivered" }),
      inboxEnv(7, "e7", "x", { status: "acked" }),
      { seq: 8, event_id: "e8", kind: "inbox:insert", payload: { status: "pending" } },
      inboxEnv(9, "e9", "   "),
      inboxEnv(10, "e10", "x", { target_agent_id: "someone-else" }),
      inboxEnv(11, "e11", "x", { target_session_id: "other-session" }),
      { seq: 12, event_id: "e12", kind: "inbox:insert", payload: null },
      { seq: 13, event_id: "e13", kind: "inbox:insert", payload: ["pending"] },
      { seq: 14, event_id: "e14", kind: "inbox:insert", payload: "pending" },
    ];
    for (const env of cases) {
      expect(actionableInboxMessage(env, SESSION), env.event_id).toBeNull();
    }
    // Explicitly addressed to this session is actionable.
    expect(
      actionableInboxMessage(
        inboxEnv(15, "e15", "for me", { target_agent_id: SESSION, target_session_id: SESSION }),
        SESSION,
      ),
    ).toBe("for me");
  });
});

describe("runInboxLoop forwarding", () => {
  it("forwards in seq order, acking only after each successful forward", async () => {
    const transport = new FakeTransport();
    transport.batches = [
      [inboxEnv(3, "e3", "third"), inboxEnv(1, "e1", "first"), inboxEnv(2, "e2", "second")],
    ];
    const { stats, forwarded, order } = await runLoop(transport, { maxPolls: 2 });
    expect(forwarded).toEqual(["first", "second", "third"]);
    expect(order).toEqual([
      "forward:first",
      "ack:e1",
      "forward:second",
      "ack:e2",
      "forward:third",
      "ack:e3",
    ]);
    expect(stats.forwarded).toBe(3);
    expect(stats.acked).toBe(3);
  });

  it("ack 502 redelivery retries ack without re-injecting", async () => {
    const transport = new FakeTransport();
    const env = inboxEnv(1, "e1", "owner message");
    transport.batches = [[env], [env]];
    let ackCalls = 0;
    transport.ackImpl = (eventId) => {
      ackCalls++;
      if (ackCalls === 1) {
        return Promise.reject(new DaemonHttpError(502, "ack message", "ack persistence failed"));
      }
      return Promise.resolve({ event_id: eventId, seq: 1, state: "acked" });
    };
    const { stats, forwarded } = await runLoop(transport, { maxPolls: 2 });
    expect(forwarded).toEqual(["owner message"]); // injected exactly once
    expect(transport.ackAttempts).toEqual(["e1", "e1"]); // ack retried on redelivery
    expect(stats.ackOnlyRetries).toBe(1);
    expect(stats.ackFailures).toBe(1);
    expect(stats.acked).toBe(1);
  });

  it("forward failure leaves the event unacked and un-deduped for redelivery", async () => {
    const transport = new FakeTransport();
    const env = inboxEnv(1, "e1", "retry me");
    transport.batches = [[env], [env]];
    const { stats, forwarded, order } = await runLoop(transport, {
      maxPolls: 2,
      forwardImpl: (_text, call) => {
        if (call === 1) throw new Error("PromptDroppedError: cost cap");
        return Promise.resolve();
      },
    });
    // First attempt rejected (recorded by the fake), second succeeded.
    expect(forwarded).toEqual(["retry me", "retry me"]);
    expect(order.filter((o) => o.startsWith("ack:"))).toEqual(["ack:e1"]);
    expect(stats.forwardFailures).toBe(1);
    expect(stats.forwarded).toBe(1);
    expect(stats.acked).toBe(1);
  });

  it("filters non-actionable envelopes with no forward and no ack", async () => {
    const transport = new FakeTransport();
    transport.batches = [
      [
        inboxEnv(1, "t1", "task text", {}, "tasks:update"),
        inboxEnv(2, "d1", "gone", {}, "inbox:delete"),
        inboxEnv(3, "a1", "already", { status: "acked" }),
        inboxEnv(4, "ok1", "actionable"),
      ],
    ];
    const { stats, forwarded } = await runLoop(transport, { maxPolls: 1 });
    expect(forwarded).toEqual(["actionable"]);
    expect(transport.ackAttempts).toEqual(["ok1"]);
    expect(stats.skippedNonActionable).toBe(3);
  });

  it("bounded dedup evicts oldest; evicted redelivery re-forwards (daemon ack is primary guard)", async () => {
    const transport = new FakeTransport();
    const e1 = inboxEnv(1, "e1", "one");
    transport.batches = [
      [e1, inboxEnv(2, "e2", "two"), inboxEnv(3, "e3", "three")],
      [e1],
    ];
    transport.ackImpl = (eventId) =>
      Promise.reject(new DaemonHttpError(502, "ack message", "ack persistence failed"));
    const { forwarded } = await runLoop(transport, { maxPolls: 2, dedupCapacity: 2 });
    // e1 was evicted by e2/e3 (capacity 2) while its ack kept failing,
    // so its redelivery forwards again. With a persisted ack the
    // daemon never redelivers, which is why eviction is safe.
    expect(forwarded).toEqual(["one", "two", "three", "one"]);
  });
});

describe("runInboxLoop identity and rebind", () => {
  it("never polls when not the current main", async () => {
    const transport = new FakeTransport();
    transport.batches = [[inboxEnv(1, "e1", "x")]];
    const { stats } = await runLoop(transport, { isCurrentMain: () => false, maxPolls: 5 });
    expect(transport.pollInputs).toEqual([]);
    expect(stats.polls).toBe(0);
  });

  it("stops mid-batch when identity is lost, without forwarding or acking the rest", async () => {
    const transport = new FakeTransport();
    transport.batches = [
      [inboxEnv(1, "e1", "first"), inboxEnv(2, "e2", "second")],
      [inboxEnv(3, "e3", "third")],
    ];
    let current = true;
    const { stats, forwarded } = await runLoop(transport, {
      maxPolls: 5,
      isCurrentMain: () => current,
      forwardImpl: () => {
        current = false; // superseded in-process right after first handoff
        return Promise.resolve();
      },
    });
    expect(forwarded).toEqual(["first"]);
    expect(transport.ackAttempts).toEqual(["e1"]);
    expect(stats.polls).toBe(1);
  });

  it("rebinds through getTransport and polls with the current session id after transport failure", async () => {
    const transport = new FakeTransport();
    let session = "s1";
    let transportResolves = 0;
    transport.batches = [[inboxEnv(1, "e1", "after rebind")]];
    let pollCalls = 0;
    transport.pollImpl = (_call, _signal) => {
      pollCalls++;
      if (pollCalls === 1) {
        session = "s2"; // rebind landed on the new session identity
        return Promise.reject(new DaemonUnreachableError("poll messages", new Error("ECONNREFUSED")));
      }
      return Promise.resolve({ messages: transport.batches.shift() ?? [], timed_out: false });
    };
    const { stats, forwarded } = await runLoop(transport, {
      maxPolls: 2,
      getSessionId: () => session,
      getTransport: async () => {
        transportResolves++;
        return transport;
      },
    });
    expect(forwarded).toEqual(["after rebind"]);
    expect(transport.pollInputs.map((p) => p.sessionId)).toEqual(["s1", "s2"]);
    expect(transportResolves).toBeGreaterThanOrEqual(2);
    expect(stats.transportFailures).toBe(1);
  });
});

function fakeBinding(transport: FakeTransport, role: string, sessionId = SESSION) {
  let getClientCalls = 0;
  return {
    binding: {
      sessionId,
      role,
      getClient: async () => {
        getClientCalls++;
        return transport;
      },
    },
    getClientCalls: () => getClientCalls,
  };
}

function fakeCtx(kind: string, withAsyncJob = false): ExtensionContextLike {
  const ctx: ExtensionContextLike = {
    cwd: ".",
    agent: { kind },
    sessionManager: { getSessionId: () => SESSION },
  };
  if (withAsyncJob) {
    ctx.startAsyncJob = () => "job-1";
    ctx.cancelAsyncJob = () => true;
  }
  return ctx;
}

describe("startInboxJob gates", () => {
  it("subagent/unknown sessions never start and never poll", () => {
    const transport = new FakeTransport();
    const pi: ExtensionAPILike = {
      on: () => undefined,
      registerTool: () => undefined,
      sendUserMessage: async () => undefined,
    };
    const sub = fakeBinding(transport, "subagent");
    expect(
      startInboxJob(fakeCtx("sub"), pi, sub.binding, { isCurrentMain: () => true }),
    ).toBeNull();
    const mismatched = fakeBinding(transport, "subagent");
    expect(
      startInboxJob(fakeCtx("main"), pi, mismatched.binding, { isCurrentMain: () => true }),
    ).toBeNull();
    const advisor = fakeBinding(transport, "main");
    expect(
      startInboxJob(fakeCtx("advisor"), pi, advisor.binding, { isCurrentMain: () => true }),
    ).toBeNull();
    expect(sub.getClientCalls()).toBe(0);
    expect(transport.pollInputs).toEqual([]);
  });

  it("refuses to start without an injection path", () => {
    const transport = new FakeTransport();
    const { binding, getClientCalls } = fakeBinding(transport, "main");
    const pi: ExtensionAPILike = { on: () => undefined, registerTool: () => undefined };
    expect(startInboxJob(fakeCtx("main"), pi, binding, { isCurrentMain: () => true })).toBeNull();
    expect(getClientCalls()).toBe(0);
  });

  it("starts via ctx.startAsyncJob when provided and injects with attribution agent", async () => {
    const transport = new FakeTransport();
    transport.batches = [[inboxEnv(1, "e1", "hello main")]];
    const { binding } = fakeBinding(transport, "main");
    const sent: { text: string; attribution?: string }[] = [];
    let runFn: ((c: { signal: AbortSignal; isShutdown: () => boolean; reportProgress: (t: string) => void }) => Promise<string>) | null =
      null;
    let cancelledId: string | null = null;
    const ctx = fakeCtx("main", true);
    ctx.startAsyncJob = (_label, run) => {
      runFn = run as typeof runFn;
      return "job-42";
    };
    ctx.cancelAsyncJob = (id) => {
      cancelledId = id;
      return true;
    };
    const pi: ExtensionAPILike = {
      on: () => undefined,
      registerTool: () => undefined,
      sendUserMessage: async (text, options) => {
        sent.push({ text, attribution: options?.attribution });
      },
    };
    const handle = startInboxJob(ctx, pi, binding, {
      isCurrentMain: () => true,
      maxPolls: 1,
    });
    expect(handle).not.toBeNull();
    expect(handle?.jobId).toBe("job-42");
    expect(handle?.viaAsyncJob).toBe(true);
    expect(runFn).not.toBeNull();
    const result = await runFn!({
      signal: new AbortController().signal,
      isShutdown: () => false,
      reportProgress: () => undefined,
    });
    expect(result).toContain("forwarded=1");
    const stats = await handle!.done;
    expect(stats.forwarded).toBe(1);
    expect(sent).toEqual([{ text: "hello main", attribution: "agent" }]);
    handle!.cancel();
    expect(cancelledId).toBe("job-42");
  });

  it("startAsyncJob throwing (host job limit) falls back to the process-side loop", async () => {
    const transport = new FakeTransport();
    transport.batches = [[inboxEnv(1, "e1", "fallback works")]];
    const { binding } = fakeBinding(transport, "main");
    const sent: string[] = [];
    const ctx = fakeCtx("main", true);
    ctx.startAsyncJob = () => {
      throw new Error("async job limit reached");
    };
    const pi: ExtensionAPILike = {
      on: () => undefined,
      registerTool: () => undefined,
      sendUserMessage: async (text) => {
        sent.push(text);
      },
    };
    const handle = startInboxJob(ctx, pi, binding, {
      isCurrentMain: () => true,
      maxPolls: 1,
    });
    expect(handle).not.toBeNull();
    expect(handle?.jobId).toBeNull();
    expect(handle?.viaAsyncJob).toBe(false);
    const stats = await handle!.done;
    expect(stats.forwarded).toBe(1);
    expect(sent).toEqual(["fallback works"]);
  });

  it("cancellation stops the fallback loop promptly with no poll after cancel", async () => {
    const transport = new FakeTransport();
    let pollsEntered = 0;
    const entered = Promise.withResolvers<void>();
    transport.pollImpl = (_call, signal) => {
      pollsEntered++;
      entered.resolve();
      return new Promise<PollMessagesResponse>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(abortError()),
          { once: true },
        );
      });
    };
    const { binding } = fakeBinding(transport, "main");
    const pi: ExtensionAPILike = {
      on: () => undefined,
      registerTool: () => undefined,
      sendUserMessage: async () => undefined,
    };
    const handle = startInboxJob(fakeCtx("main"), pi, binding, {
      isCurrentMain: () => true,
      retryDelayMs: 1,
    });
    expect(handle).not.toBeNull();
    expect(handle?.viaAsyncJob).toBe(false);
    await entered.promise;
    handle!.cancel();
    const stats = await handle!.done;
    expect(stats.polls).toBe(1);
    // Two event-loop turns: a zombie loop would re-enter poll here.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pollsEntered).toBe(1);
  });
});

describe("DaemonClient poll/ack wire shape", () => {
  let server: Server | null = null;
  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (server === null) return resolve();
      server.close(() => resolve());
    });
    server = null;
  });

  it("posts session_id/timeout_ms to /messages/poll and event_id to /messages/ack with bearer", async () => {
    const seen: { route: string; auth?: string; body: unknown }[] = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
        seen.push({ route: req.url ?? "", auth: req.headers.authorization, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        if ((req.url ?? "").startsWith("/messages/poll")) {
          res.end(JSON.stringify({ messages: [inboxEnv(1, "e1", "hi")], timed_out: false }));
        } else {
          res.end(JSON.stringify({ event_id: "e1", seq: 1, state: "acked" }));
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const client = new DaemonClient(`http://127.0.0.1:${port}`, "test-token");
    const poll = await client.pollMessages({ sessionId: "m1", timeoutMs: 1500 });
    expect(poll.timed_out).toBe(false);
    expect(poll.messages[0]?.event_id).toBe("e1");
    const ack = await client.ackMessage("e1");
    expect(ack).toEqual({ event_id: "e1", seq: 1, state: "acked" });
    expect(seen[0]).toEqual({
      route: "/messages/poll",
      auth: "Bearer test-token",
      body: { session_id: "m1", timeout_ms: 1500 },
    });
    expect(seen[1]?.body).toEqual({ event_id: "e1" });
  });

  it("pre-aborted poll signal rejects as abort with zero requests", async () => {
    let hits = 0;
    server = createServer((_req, res) => {
      hits++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const client = new DaemonClient(`http://127.0.0.1:${port}`, "test-token");
    const err = await client
      .pollMessages({ sessionId: "m1", timeoutMs: 100 }, { signal: AbortSignal.abort() })
      .catch((e: unknown) => e);
    expect(isAbortError(err)).toBe(true);
    expect(hits).toBe(0);
  });
});
