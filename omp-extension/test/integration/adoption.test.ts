// Adoption/recovery against the real daemon binary (extension
// launcher path): cold spawn, second-client adoption of the same
// healthy instance, session registration landing upstream, and
// replacement spawn after a hard kill — all with the daemon pointed
// at the controlled FakeUpstream. No OMP host and no live service.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureDaemon } from "../../src/daemon/launcher.js";
import { SessionBinding } from "../../src/session/start.js";
import {
  ageDaemonLock,
  clientForWorkspace,
  daemonBinaryAvailableSync,
  ensureDaemonBinary,
  HARNESS_FAKE_API_KEY,
  makeScratchWorkspace,
  removeWorkspace,
  waitUntil,
} from "./daemonHarness.js";
import { FakeUpstream } from "./fakeUpstream.js";

const available = daemonBinaryAvailableSync();
if (!available) {
  console.warn(
    "[integration:adoption] skipped: no daemon binary and no go toolchain found; " +
      "build one (see omp-extension/README.md) or set TC_TEST_DAEMON_BIN",
  );
}
const suite = available ? describe : describe.skip;

const SESSION_ID = "fixture-session-adopt";

suite("daemon adoption and recovery (real binary)", () => {
  let upstream: FakeUpstream;
  let binary: string;
  let workspaceDir = "";
  let workspaceId = "";
  let firstPid = 0;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    upstream = await FakeUpstream.start();
    binary = await ensureDaemonBinary();
    for (const key of [
      "TC_SUPABASE_URL",
      "TC_SUPABASE_API_KEY",
      "TC_SUPABASE_ACCESS_TOKEN",
      "TC_DAEMON_LISTEN_ADDR",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env["TC_SUPABASE_URL"] = upstream.url;
    process.env["TC_SUPABASE_API_KEY"] = HARNESS_FAKE_API_KEY;
    process.env["TC_SUPABASE_ACCESS_TOKEN"] = "";
    process.env["TC_DAEMON_LISTEN_ADDR"] = "127.0.0.1:0";
  }, 180_000);

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await upstream?.close();
  }, 30_000);

  it("cold-spawns via the extension launcher and registers the session upstream", async () => {
    workspaceDir = await makeScratchWorkspace("adopt-");
    const conn = await ensureDaemon(workspaceDir, { binary, logger: () => undefined });
    expect(conn.spawned).toBe(true);
    expect(conn.pid).not.toBeNull();
    firstPid = conn.pid as number;
    workspaceId = conn.workspaceId;

    const binding = new SessionBinding({
      workspaceDir,
      sessionId: SESSION_ID,
      role: "main",
      ensure: { binary, logger: () => undefined },
    });
    const registration = await binding.ensureRegistered();
    expect(registration.spawned).toBe(false);
    expect(registration.daemonPid).toBe(firstPid);

    const agentRow = upstream
      .rows("agents")
      .find((r) => r["agent_id"] === SESSION_ID && r["workspace_id"] === workspaceId);
    expect(agentRow?.["status"]).toBe("online");
    expect(agentRow?.["role"]).toBe("main");
  }, 60_000);

  it("a second ensure adopts the same healthy daemon (no second spawn)", async () => {
    const adopted = await ensureDaemon(workspaceDir, { binary, logger: () => undefined });
    expect(adopted.spawned).toBe(false);
    expect(adopted.pid).toBe(firstPid);
    expect(adopted.workspaceId).toBe(workspaceId);
    const health = await adopted.client.health(2_000);
    expect(health.ok).toBe(true);
    expect(health.pid).toBe(firstPid);
  }, 30_000);

  it("replaces a hard-killed daemon with a fresh spawn for the same workspace", async () => {
    process.kill(firstPid, "SIGKILL");
    await waitUntil("old daemon health gone", 10_000, async () => {
      try {
        const stale = await clientForWorkspace(workspaceDir).catch(() => null);
        if (stale === null) return true;
        await stale.health(300);
        return false;
      } catch {
        return true;
      }
    });

    // Hard-kill recovery boundary (observed, recorded in evidence):
    // the dead owner's lock is not stealable until it is 30s old
    // (daemon instance stale horizon), and a replacement spawn
    // before then exits via the adopting-existing path while the
    // launcher probes the dead endpoint. Waiting out the horizon
    // would make this suite slow, so simulate its passage by ageing
    // the lock owner's started_at past the horizon — the horizon
    // logic itself is covered by the daemon's instance unit tests;
    // what this test proves is that a stale-locked workspace is
    // replaced by a fresh spawn under the same workspace identity.
    await ageDaemonLock(workspaceDir);

    const replacement = await ensureDaemon(workspaceDir, { binary, logger: () => undefined });
    expect(replacement.spawned).toBe(true);
    expect(replacement.workspaceId).toBe(workspaceId);
    expect(replacement.pid).not.toBeNull();
    expect(replacement.pid).not.toBe(firstPid);

    const health = await replacement.client.health(2_000);
    expect(health.ok).toBe(true);
    expect(health.workspace_id).toBe(workspaceId);

    process.kill(replacement.pid as number, "SIGTERM");
    await waitUntil("replacement daemon stopped", 10_000, async () => {
      try {
        await replacement.client.health(300);
        return false;
      } catch {
        return true;
      }
    });
    await removeWorkspace(workspaceDir);
  }, 60_000);
});
