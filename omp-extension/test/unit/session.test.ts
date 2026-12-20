import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RegistrationError,
  SessionBinding,
  handleSessionStart,
  mapAgentRole,
} from "../../src/session/start.js";
import type { Spawner } from "../../src/daemon/launcher.js";
import { FAKE_WS, startFakeDaemon, type FakeDaemon } from "../helpers/fakeDaemon.js";

let daemon: FakeDaemon | null = null;
let daemon2: FakeDaemon | null = null;

afterEach(async () => {
  await daemon?.close();
  await daemon2?.close();
  daemon = null;
  daemon2 = null;
});

async function freshWorkspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "tc-ext-session-"));
}

/** The fetch rejection a deadline-fired internal abort produces. */
function abortNamed(message = "The operation was aborted."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

describe("mapAgentRole", () => {
  it("maps main→main and sub→subagent, rejects anything else", () => {
    expect(mapAgentRole("main")).toBe("main");
    expect(mapAgentRole("sub")).toBe("subagent");
    expect(() => mapAgentRole("advisor")).toThrow(/unknown OMP agent kind/);
    expect(() => mapAgentRole("")).toThrow(/unknown OMP agent kind/);
  });
});

describe("handleSessionStart + registration", () => {
  it("registers the agent first, then the session complement, in order", async () => {
    const dir = await freshWorkspace();
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir);
    };
    const binding = await handleSessionStart(
      {
        cwd: dir,
        agent: { kind: "main" },
        sessionManager: { getSessionId: () => "session-abc" },
      },
      { ensure: { spawner, logger: () => undefined, spawnTimeoutMs: 10_000 } },
    );
    const reg = binding.registration;
    expect(reg?.sessionId).toBe("session-abc");
    expect(reg?.role).toBe("main");
    expect(reg?.workspaceId).toBe(FAKE_WS);
    expect(reg?.spawned).toBe(true);
    expect(daemon?.calls.order).toEqual(["agents/register", "sessions/register"]);
    const agentBody = daemon?.calls.agentBodies[0] as { session_id: string; role: string };
    expect(agentBody).toEqual({ session_id: "session-abc", role: "main", workspace_id: FAKE_WS });
    // Bearer was presented on every daemon request.
    expect(daemon?.calls.authHeaders.every((h) => h === "Bearer fake-loopback-token-for-tests")).toBe(true);
  });

  it("maps a subagent session_start to daemon role subagent", async () => {
    const dir = await freshWorkspace();
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir);
    };
    const binding = await handleSessionStart(
      {
        cwd: dir,
        agent: { kind: "sub" },
        sessionManager: { getSessionId: () => "session-sub-1" },
      },
      { ensure: { spawner, logger: () => undefined, spawnTimeoutMs: 10_000 } },
    );
    expect(binding.role).toBe("subagent");
    expect(binding.registration?.role).toBe("subagent");
  });

  it("treats agent-register failure as registration failure, not a healthy success", async () => {
    const dir = await freshWorkspace();
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir, { failAgentRegister: true });
    };
    const err = await handleSessionStart(
      {
        cwd: dir,
        agent: { kind: "main" },
        sessionManager: { getSessionId: () => "session-fail" },
      },
      { ensure: { spawner, logger: () => undefined, spawnTimeoutMs: 10_000 } },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegistrationError);
    const regErr = err as RegistrationError;
    expect(regErr.stage).toBe("agent-register");
    expect(regErr.healthyListener).toBe(true); // health was fine; the write failed
    // The transport complement must not run as an alternate success path.
    expect(daemon?.calls.sessionRegister).toBe(0);
  });

  it("re-registers the same session payload after daemon loss before reuse", async () => {
    const dir = await freshWorkspace();
    let spawns = 0;
    const spawner: Spawner = async () => {
      spawns++;
      if (spawns === 1) {
        daemon = await startFakeDaemon(dir, { pid: 1111, startedAt: "2026-01-01T00:00:00Z" });
      } else {
        daemon2 = await startFakeDaemon(dir, { pid: 2222, startedAt: "2026-01-01T00:05:00Z" });
      }
    };
    const binding = new SessionBinding({
      workspaceDir: dir,
      sessionId: "session-restart",
      role: "main",
      ensure: { spawner, logger: () => undefined, spawnTimeoutMs: 10_000 },
    });
    const first = await binding.ensureRegistered();
    expect(first.daemonPid).toBe(1111);

    // Daemon dies; a replacement (new pid/started_at) takes over the files.
    await daemon?.close();
    daemon = null;
    const second = await binding.ensureRegistered();
    expect(second.daemonPid).toBe(2222);
    expect(second.sessionId).toBe("session-restart");
    // Same payload re-registered on the replacement: upsert-convergent.
    expect(daemon2?.calls.agentRegister).toBe(1);
    const body = daemon2?.calls.agentBodies[0] as { session_id: string; role: string };
    expect(body.session_id).toBe("session-restart");
    expect(body.role).toBe("main");

    // Healthy cache hit: no further registrations.
    const third = await binding.ensureRegistered();
    expect(third.daemonPid).toBe(2222);
    expect(daemon2?.calls.agentRegister).toBe(1);
  }, 20_000);
});

describe("bounded register retry after an aborted attempt", () => {
  const FAST_RETRY = {
    maxAttempts: 3,
    timeoutMs: 1_000,
    baseDelayMs: 1,
    maxDelayMs: 2,
    deadlineMs: 5_000,
  } as const;

  it("registers on retry when the first register attempt aborts after a healthy cold-spawn ensure", async () => {
    const dir = await freshWorkspace();
    const logs: string[] = [];
    let registerAttempts = 0;
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/agents/register")) {
        registerAttempts++;
        if (registerAttempts === 1) throw abortNamed();
      }
      return fetch(input, init);
    };
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir);
    };
    const binding = await handleSessionStart(
      {
        cwd: dir,
        agent: { kind: "main" },
        sessionManager: { getSessionId: () => "session-abort-recover" },
      },
      {
        ensure: { spawner, fetchImpl, logger: () => undefined, spawnTimeoutMs: 10_000 },
        logger: (message) => logs.push(message),
        registerRetry: FAST_RETRY,
      },
    );
    // One aborted attempt, one landed retry — identical upsert payload,
    // session complement only after the agent write succeeded.
    expect(registerAttempts).toBe(2);
    expect(logs.some((m) => m.includes("register attempt aborted or unreachable; retrying"))).toBe(true);
    expect(daemon?.calls.agentRegister).toBe(1);
    expect(daemon?.calls.order).toEqual(["agents/register", "sessions/register"]);
    expect(binding.registration?.sessionId).toBe("session-abort-recover");
    // The tools path works on the recovered registration, no /new needed.
    const client = await binding.getClient();
    await expect(client.listTasks()).resolves.toEqual({ tasks: [] });
  });

  it("fails loud and bounded when every register attempt aborts, then recovers on a later ensure", async () => {
    const dir = await freshWorkspace();
    const logs: string[] = [];
    let registerAttempts = 0;
    let failRegisters = true;
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/agents/register")) {
        registerAttempts++;
        if (failRegisters) throw abortNamed();
      }
      return fetch(input, init);
    };
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir);
    };
    const binding = new SessionBinding({
      workspaceDir: dir,
      sessionId: "session-exhaust",
      role: "main",
      ensure: { spawner, fetchImpl, logger: () => undefined, spawnTimeoutMs: 10_000 },
      logger: (message) => logs.push(message),
      registerRetry: FAST_RETRY,
    });
    const started = Date.now();
    const err = await binding.ensureRegistered().catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(3_000); // bounded: never hangs
    expect(registerAttempts).toBe(3); // exactly maxAttempts, no more
    expect(err).toBeInstanceOf(RegistrationError);
    expect((err as RegistrationError).stage).toBe("agent-register");
    expect((err as RegistrationError).healthyListener).toBe(true);
    expect(logs.some((m) => m.includes("register retry exhausted"))).toBe(true);
    // Never silently registered, complement never ran as a fallback.
    expect(binding.registration).toBeNull();
    expect(daemon?.calls.sessionRegister).toBe(0);

    // A later ensure re-runs the bounded sequence from scratch (the
    // binding is not wedged) and registers once the transport recovers.
    failRegisters = false;
    const recovered = await binding.ensureRegistered();
    expect(recovered.sessionId).toBe("session-exhaust");
    expect(daemon?.calls.agentRegister).toBe(1);
    expect(daemon?.calls.sessionRegister).toBe(1);
  });

  it("does not let the short health-probe timeout govern a slow cold register write", async () => {
    const dir = await freshWorkspace();
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir, { agentRegisterDelayMs: 350 });
    };
    const binding = await handleSessionStart(
      {
        cwd: dir,
        agent: { kind: "main" },
        sessionManager: { getSessionId: () => "session-slow-register" },
      },
      {
        // Health answers fast locally, but 100ms is far below the 350ms
        // register write: inheriting it as the client default would
        // abort the single attempt.
        ensure: { spawner, logger: () => undefined, spawnTimeoutMs: 10_000, healthTimeoutMs: 100 },
        registerRetry: { maxAttempts: 1 },
      },
    );
    expect(binding.registration?.sessionId).toBe("session-slow-register");
    expect(daemon?.calls.agentRegister).toBe(1);
  }, 20_000);

  it("serializes concurrent ensureRegistered callers into one registration sequence", async () => {
    const dir = await freshWorkspace();
    let registerAttempts = 0;
    let activeRegisters = 0;
    let maxActiveRegisters = 0;
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (!input.endsWith("/agents/register")) return fetch(input, init);
      registerAttempts++;
      activeRegisters++;
      maxActiveRegisters = Math.max(maxActiveRegisters, activeRegisters);
      try {
        if (registerAttempts === 1) throw abortNamed();
        return await fetch(input, init);
      } finally {
        activeRegisters--;
      }
    };
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir);
    };
    const binding = new SessionBinding({
      workspaceDir: dir,
      sessionId: "session-concurrent",
      role: "main",
      ensure: { spawner, fetchImpl, logger: () => undefined, spawnTimeoutMs: 10_000 },
      logger: () => undefined,
      registerRetry: FAST_RETRY,
    });
    const [first, second] = await Promise.all([
      binding.ensureRegistered(),
      binding.ensureRegistered(),
    ]);
    expect(second).toBe(first); // same joined sequence, same result
    expect(registerAttempts).toBe(2); // one abort + one retry, not per-caller sequences
    expect(maxActiveRegisters).toBe(1);
    expect(daemon?.calls.agentRegister).toBe(1);
    expect(daemon?.calls.sessionRegister).toBe(1);
  });

  it("cancelPendingRegistration stops a hung register attempt without retrying", async () => {
    const dir = await freshWorkspace();
    let registerAttempts = 0;
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (!input.endsWith("/agents/register")) return fetch(input, init);
      registerAttempts++;
      const { promise, reject } = Promise.withResolvers<Response>();
      const signal = init?.signal ?? undefined;
      if (signal === undefined || signal.aborted) {
        reject(abortNamed());
      } else {
        signal.addEventListener("abort", () => reject(abortNamed()), { once: true });
      }
      return await promise;
    };
    const spawner: Spawner = async () => {
      daemon = await startFakeDaemon(dir);
    };
    const binding = new SessionBinding({
      workspaceDir: dir,
      sessionId: "session-cancelled",
      role: "main",
      ensure: { spawner, fetchImpl, logger: () => undefined, spawnTimeoutMs: 10_000 },
      logger: () => undefined,
      registerRetry: FAST_RETRY,
    });
    const outcome = binding.ensureRegistered().then(
      () => null,
      (e: unknown) => e,
    );
    await vi.waitFor(() => expect(registerAttempts).toBe(1));
    binding.cancelPendingRegistration();
    const err = await outcome;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("AbortError");
    expect(registerAttempts).toBe(1); // cancellation is not retried
    expect(binding.registration).toBeNull();
    expect(daemon?.calls.sessionRegister).toBe(0);
  });
});
