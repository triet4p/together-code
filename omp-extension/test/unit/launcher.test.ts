import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDaemon, resolveDaemonBinary, type Spawner } from "../../src/daemon/launcher.js";
import { FAKE_WS, startFakeDaemon, type FakeDaemon } from "../helpers/fakeDaemon.js";

const silent = () => undefined;

let wsDir = "";
let daemon: FakeDaemon | null = null;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

async function freshWorkspace(): Promise<string> {
  wsDir = await mkdtemp(path.join(tmpdir(), "tc-ext-ensure-"));
  return wsDir;
}

describe("ensureDaemon convergence", () => {
  it("cold start spawns once and concurrent ensures converge on one daemon", async () => {
    const dir = await freshWorkspace();
    let spawns = 0;
    const spawner: Spawner = async () => {
      spawns++;
      // Real 120ms startup delay: this exercises genuine cross-call
      // contention against the platform clock (real HTTP server + fs lock
      // polling), which fake timers cannot drive deterministically.
      await new Promise((r) => setTimeout(r, 120));
      daemon = await startFakeDaemon(dir);
    };
    const [a, b] = await Promise.all([
      ensureDaemon(dir, { spawner, logger: silent, spawnTimeoutMs: 10_000 }),
      ensureDaemon(dir, { spawner, logger: silent, spawnTimeoutMs: 10_000 }),
    ]);
    expect(spawns).toBe(1);
    expect(a.workspaceId).toBe(FAKE_WS);
    expect(b.workspaceId).toBe(a.workspaceId);
    expect(a.baseUrl).toBe(b.baseUrl);
    expect([a.spawned, b.spawned].filter(Boolean)).toHaveLength(1);
  }, 20_000);

  it("adopts an already-healthy daemon without spawning", async () => {
    const dir = await freshWorkspace();
    daemon = await startFakeDaemon(dir);
    const spawner: Spawner = async () => {
      throw new Error("must not spawn");
    };
    const conn = await ensureDaemon(dir, { spawner, logger: silent });
    expect(conn.spawned).toBe(false);
    expect(conn.workspaceId).toBe(FAKE_WS);
    expect(conn.pid).toBe(4242);
  });

  it("fails loudly on corrupt discovery and never spawns over it", async () => {
    const dir = await freshWorkspace();
    await mkdir(path.join(dir, ".tmp", "daemon"), { recursive: true });
    await writeFile(path.join(dir, ".tmp", "daemon", "endpoint.json"), "{broken", "utf8");
    let spawns = 0;
    const spawner: Spawner = async () => {
      spawns++;
    };
    await expect(ensureDaemon(dir, { spawner, logger: silent })).rejects.toThrow(
      /not valid JSON/,
    );
    expect(spawns).toBe(0);
  });

  it("resolves the default binary under the workspace .tmp/bin, env overridable", async () => {
    const dir = await freshWorkspace();
    const exe = process.platform === "win32" ? "tc-daemon.exe" : "tc-daemon";
    expect(resolveDaemonBinary(dir)).toBe(path.join(dir, ".tmp", "bin", exe));
    expect(resolveDaemonBinary(dir, { env: { TC_DAEMON_BIN: "custom/daemon-x" } })).toBe(
      path.join(dir, "custom", "daemon-x"),
    );
  });
});
