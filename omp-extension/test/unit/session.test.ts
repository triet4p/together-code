import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
