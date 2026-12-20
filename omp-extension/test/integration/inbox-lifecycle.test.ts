// Inbox routing/ack and per-session lifecycle against the REAL
// daemon binary backed by the controlled FakeUpstream:
//
// - a pending inbox row is forwarded once by the extension job and
//   acked upstream (daemon persists the ack before queue-acking);
// - when ack persistence fails upstream, the daemon answers 502 and
//   the row stays pending; after the fault clears and the daemon is
//   restarted (fallback replay re-enqueues the still-pending row),
//   the same live extension job retries the ack WITHOUT re-forwarding;
// - heartbeat beats land upstream as online agent rows, clean
//   teardown lands `offline` without touching task rows, no beat
//   follows teardown, and a departed session's poll comes back empty.
//
// Redelivery boundary, honestly: the daemon queue is process-local
// and its ack-timeout redelivery window is a fixed daemon default
// (30s), so this suite drives redelivery through the daemon's own
// restart-replay path (fallback poll from a reset cursor re-enqueues
// still-pending rows) instead of waiting out the window. The ack
// timeout expiry itself is covered by the daemon's unit suites.
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runInboxLoop } from "../../src/inbox/job.js";
import { SessionBinding } from "../../src/session/start.js";
import {
  startSessionHeartbeat,
  teardownSessionLifecycle,
  type SessionHeartbeatHandle,
} from "../../src/session/lifecycle.js";
import {
  ageDaemonLock,
  clientForWorkspace,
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
    "[integration:inbox-lifecycle] skipped: no daemon binary and no go toolchain found; " +
      "build one (see omp-extension/README.md) or set TC_TEST_DAEMON_BIN",
  );
}
const suite = available ? describe : describe.skip;

const SESSION_ID = "fixture-session-main";

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

suite("inbox delivery and lifecycle teardown (real daemon)", () => {
  let upstream: FakeUpstream;
  let binary: string;
  let daemon: DaemonHandle;
  let workspaceDir = "";
  let workspaceId = "";
  const forwarded: string[] = [];
  const jobController = new AbortController();
  let jobPromise: Promise<unknown> | null = null;
  let heartbeatHandle: SessionHeartbeatHandle | null = null;
  let binding: SessionBinding;
  const savedEnv: Record<string, string | undefined> = {};

  const seedInbox = (message: string, dedupKey: string) =>
    upstream.seed("inbox", {
      workspace_id: workspaceId,
      target_agent_id: null,
      target_session_id: SESSION_ID,
      message,
      dedup_key: dedupKey,
      status: "pending",
      delivered_at: null,
      acked_at: null,
    });

  beforeAll(async () => {
    upstream = await FakeUpstream.start();
    binary = await ensureDaemonBinary();
    daemon = await spawnDaemon({ binary, upstreamUrl: upstream.url });
    workspaceDir = daemon.workspaceDir;
    workspaceId = daemon.workspaceId;
    await upstream.waitForJoin();

    // Production binding: adopts the harness daemon and registers
    // agent + session; after a daemon restart its getClient()
    // re-ensures and re-registers before returning a live client —
    // exactly what the job needs to poll the restarted daemon.
    for (const key of ["TC_SUPABASE_URL", "TC_SUPABASE_API_KEY", "TC_SUPABASE_ACCESS_TOKEN", "TC_DAEMON_LISTEN_ADDR"]) {
      savedEnv[key] = process.env[key];
    }
    process.env["TC_SUPABASE_URL"] = upstream.url;
    process.env["TC_SUPABASE_API_KEY"] = "fixture-anon-key-not-a-real-credential";
    process.env["TC_SUPABASE_ACCESS_TOKEN"] = "";
    process.env["TC_DAEMON_LISTEN_ADDR"] = "127.0.0.1:0";
    binding = new SessionBinding({
      workspaceDir,
      sessionId: SESSION_ID,
      role: "main",
      ensure: { binary, logger: () => undefined },
    });
    await binding.ensureRegistered();

    jobPromise = runInboxLoop({
      getTransport: () => binding.getClient(),
      getSessionId: () => SESSION_ID,
      isCurrentMain: () => true,
      forward: async (text) => {
        forwarded.push(text);
      },
      signal: jobController.signal,
      pollTimeoutMs: 400,
      retryDelayMs: 50,
      logger: () => undefined,
    });
  }, 180_000);

  afterAll(async () => {
    jobController.abort();
    heartbeatHandle?.cancel();
    await jobPromise?.catch(() => undefined);
    await daemon?.stop();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (workspaceDir !== "") await removeWorkspace(workspaceDir);
    await upstream?.close();
  }, 60_000);

  it("forwards a pending inbox row once and persists the ack upstream", async () => {
    const row = seedInbox("first fixture message", "fixture-dedup-first");
    await waitUntil("first message forwarded", 15_000, () => forwarded.includes("first fixture message"));
    await waitUntil("first row acked upstream", 15_000, () =>
      upstream.rows("inbox").some((r) => r["id"] === row["id"] && r["status"] === "acked"),
    );
    expect(forwarded.filter((t) => t === "first fixture message")).toHaveLength(1);
    const ackPatch = upstream
      .requestsFor("PATCH", "inbox")
      .find((r) => r.query["dedup_key"] === "eq.fixture-dedup-first");
    expect(ackPatch?.body?.["status"]).toBe("acked");
  }, 60_000);

  it("retries the ack after redelivery without re-forwarding", async () => {
    upstream.setFault((req) =>
      req.method === "PATCH" && req.table === "inbox" ? 400 : null,
    );
    const row = seedInbox("second fixture message", "fixture-dedup-second");
    await waitUntil("second message forwarded", 15_000, () =>
      forwarded.includes("second fixture message"),
    );
    await waitUntil("ack persistence attempted and refused", 15_000, () =>
      upstream
        .requestsFor("PATCH", "inbox")
        .some((r) => r.query["dedup_key"] === "eq.fixture-dedup-second"),
    );
    // Settle window for the extension job to observe the daemon 502.
    await delay(400);
    expect(upstream.row("inbox", Number(row["id"]))?.["status"]).toBe("pending");

    upstream.setFault(null);
    const joinsBefore = upstream.joinedTopics.length;
    await daemon.stop();
    // Node's Windows SIGTERM hard-terminates the daemon without its
    // Go lock cleanup, so age the dead lock past the stale horizon
    // (see harness) before respawning the same workspace.
    await ageDaemonLock(workspaceDir);
    // Restart-replay: with the fallback cursor gone, the new daemon's
    // first reconciliation pass re-enqueues still-pending inbox rows.
    await rm(path.join(workspaceDir, ".tmp", "daemon", "fallback-cursor.json"), {
      force: true,
    });
    daemon = await spawnDaemon({ binary, upstreamUrl: upstream.url, workspaceDir });
    expect(daemon.workspaceId).toBe(workspaceId);
    await waitUntil("restarted daemon joined realtime", 15_000, () =>
      upstream.joinedTopics.length > joinsBefore,
    );

    await waitUntil("second row acked after redelivery", 20_000, () =>
      upstream.rows("inbox").some((r) => r["id"] === row["id"] && r["status"] === "acked"),
    );
    expect(forwarded.filter((t) => t === "second fixture message")).toHaveLength(1);

    jobController.abort();
    const stats = (await jobPromise) as {
      forwarded: number;
      acked: number;
      ackOnlyRetries: number;
      ackFailures: number;
    };
    jobPromise = null;
    expect(stats.forwarded).toBe(2);
    expect(stats.ackFailures).toBeGreaterThanOrEqual(1);
    expect(stats.ackOnlyRetries).toBeGreaterThanOrEqual(1);
    expect(stats.acked).toBeGreaterThanOrEqual(2);
  }, 90_000);

  it("beats heartbeat online, tears down offline, and leaves task rows untouched", async () => {
    const client = await clientForWorkspace(workspaceDir);
    const agentsBefore = upstream.requestsFor("PATCH", "agents").length;
    const tasksBefore = upstream.rows("tasks").map((r) => JSON.stringify(r));

    heartbeatHandle = startSessionHeartbeat(binding, { intervalMs: 200 });
    await waitUntil("heartbeat beats landed upstream", 15_000, () =>
      upstream.requestsFor("PATCH", "agents").length >= agentsBefore + 2,
    );
    const onlineRow = upstream
      .rows("agents")
      .find((r) => r["agent_id"] === SESSION_ID && r["workspace_id"] === workspaceId);
    expect(onlineRow?.["status"]).toBe("online");
    expect(typeof onlineRow?.["last_heartbeat_at"]).toBe("string");

    const outcome = await teardownSessionLifecycle({
      sessionId: SESSION_ID,
      agentId: SESSION_ID,
      lifecycle: heartbeatHandle,
      inboxJob: null,
      transport: binding.cachedClient() ?? client,
      sendOffline: true,
    });
    expect(outcome.kind).toBe("offline");
    heartbeatHandle = null;

    const offlineRow = upstream
      .rows("agents")
      .find((r) => r["agent_id"] === SESSION_ID && r["workspace_id"] === workspaceId);
    expect(offlineRow?.["status"]).toBe("offline");
    expect(upstream.rows("tasks").map((r) => JSON.stringify(r))).toEqual(tasksBefore);

    // No beat may land after teardown (it would resurrect the row).
    const patchesAtTeardown = upstream.requestsFor("PATCH", "agents").length;
    await delay(450);
    expect(upstream.requestsFor("PATCH", "agents").length).toBe(patchesAtTeardown);

    // Departed session: poll is eligible for nothing and answers empty.
    const poll = await client.pollMessages({ sessionId: SESSION_ID, timeoutMs: 300 });
    expect(poll.timed_out).toBe(true);
    expect(poll.messages).toHaveLength(0);
  }, 60_000);
});
