// Real-daemon harness for integration tests: builds (once per test
// file process) and spawns the actual daemon binary against a
// FakeUpstream, in an isolated scratch workspace under the repo's
// ignored .tmp directory. The extension side talks to the daemon
// through the landed client/launcher code; nothing needs OMP or a
// live credential.
//
// Binary resolution order: TC_TEST_DAEMON_BIN, then a previously
// built <repo>/.tmp/bin/tc-daemon(.exe), then a fresh `go build` into
// .tmp/integration/bin (go found under .tmp/tools/go/bin or on PATH). When no
// binary exists and no go toolchain can be found, suites skip with a
// clear console message instead of failing — but a go toolchain that
// is present and fails to build is a loud failure.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../../src/daemon/client.js";
import { loadDiscovery, type Discovery } from "../../src/daemon/discovery.js";

export const HARNESS_FAKE_API_KEY = "fixture-anon-key-not-a-real-credential";

type LogFn = (message: string) => void;

function repoRoot(): string {
  // test/integration/<this file> -> omp-extension -> repo root.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..");
}

export function daemonExeName(): string {
  return process.platform === "win32" ? "tc-daemon.exe" : "tc-daemon";
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function findGo(root: string): string {
  const vendored = path.join(
    root,
    ".tmp",
    "tools",
    "go",
    "bin",
    process.platform === "win32" ? "go.exe" : "go",
  );
  return vendored;
}

/**
 * Synchronous pre-suite probe: a suite may run when a binary already
 * exists or a go toolchain that could build one is present. Suites
 * use this only to skip-with-message when the daemon truly cannot be
 * built in this environment; an actual build failure stays loud.
 */
export function daemonBinaryAvailableSync(): boolean {
  const root = repoRoot();
  const fromEnv = process.env["TC_TEST_DAEMON_BIN"];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return existsSync(path.isAbsolute(fromEnv) ? fromEnv : path.resolve(root, fromEnv));
  }
  if (existsSync(path.join(root, ".tmp", "bin", daemonExeName()))) return true;
  return existsSync(findGo(root));
}

let binaryPromise: Promise<string> | null = null;

/** Resolve (building if needed) the daemon binary path for this process. */
export function ensureDaemonBinary(log: LogFn = () => undefined): Promise<string> {
  binaryPromise ??= buildDaemonBinary(log);
  return binaryPromise;
}

async function buildDaemonBinary(log: LogFn): Promise<string> {
  const root = repoRoot();
  const fromEnv = process.env["TC_TEST_DAEMON_BIN"];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    const resolved = path.isAbsolute(fromEnv) ? fromEnv : path.resolve(root, fromEnv);
    if (await exists(resolved)) return resolved;
    throw new Error(`TC_TEST_DAEMON_BIN points at missing file: ${resolved}`);
  }
  const prebuilt = path.join(root, ".tmp", "bin", daemonExeName());
  if (await exists(prebuilt)) return prebuilt;

  const outDir = path.join(root, ".tmp", "integration", "bin");
  await mkdir(outDir, { recursive: true });
  const out = path.join(outDir, `${process.pid}-${daemonExeName()}`);
  const go = findGo(root);
  log(`building daemon binary with ${go}`);
  const result = spawnSync(go, ["build", "-o", out, "./cmd/daemon"], {
    cwd: path.join(root, "daemon"),
    encoding: "utf8",
    timeout: 180_000,
  });
  if (result.error !== undefined) {
    throw new Error(
      `daemon binary unbuildable: go at ${go} could not run (${String(result.error)}); ` +
        "set TC_TEST_DAEMON_BIN or build via the documented go build step",
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `daemon binary unbuildable: go build exited ${String(result.status)}: ${String(result.stderr).slice(0, 400)}`,
    );
  }
  return out;
}

export interface DaemonHandle {
  workspaceDir: string;
  workspaceId: string;
  baseUrl: string;
  pid: number;
  client: DaemonClient;
  stop(): Promise<void>;
  killHard(): Promise<void>;
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function waitFor(
  label: string,
  timeoutMs: number,
  check: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(50);
  }
}

export interface SpawnDaemonOptions {
  binary: string;
  upstreamUrl: string;
  /** Existing workspace to reuse (restart); fresh scratch workspace when omitted. */
  workspaceDir?: string;
  log?: LogFn;
}

/**
 * Spawn the real daemon directly (not detached through the extension
 * launcher) with scaled-down intervals, pointed at the fake upstream,
 * and wait until its discovery file publishes a healthy endpoint.
 */
export async function spawnDaemon(opts: SpawnDaemonOptions): Promise<DaemonHandle> {
  const root = repoRoot();
  const scratchRoot = path.join(root, ".tmp", "integration");
  await mkdir(scratchRoot, { recursive: true });
  const workspaceDir =
    opts.workspaceDir ?? (await mkdtemp(path.join(scratchRoot, "ws-")));
  const log = opts.log ?? ((): void => undefined);

  const env: Record<string, string | undefined> = {
    ...process.env,
    TC_WORKSPACE_DIR: workspaceDir,
    TC_SUPABASE_URL: opts.upstreamUrl,
    TC_SUPABASE_API_KEY: HARNESS_FAKE_API_KEY,
    TC_SUPABASE_ACCESS_TOKEN: "",
    TC_DAEMON_LISTEN_ADDR: "127.0.0.1:0",
    TC_DAEMON_HEARTBEAT_INTERVAL: "1s",
    TC_DAEMON_POLL_INTERVAL: "15s",
    TC_DAEMON_FALLBACK_ACTIVE_INTERVAL: "1s",
    TC_DAEMON_FALLBACK_BACKOFF_MAX: "5s",
    TC_DAEMON_LONG_POLL_TIMEOUT: "2s",
    TC_DAEMON_RECONNECT_BACKOFF_MIN: "200ms",
    TC_DAEMON_RECONNECT_BACKOFF_MAX: "2s",
    TC_DAEMON_SHUTDOWN_TIMEOUT: "5s",
  };
  const child: ChildProcess = spawn(opts.binary, ["-workspace", workspaceDir], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const logLines: string[] = [];
  const capture = (chunk: Buffer): void => {
    logLines.push(chunk.toString("utf8"));
    if (logLines.length > 200) logLines.shift();
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);

  const fail = (message: string): Error =>
    new Error(`${message}\ndaemon output tail:\n${logLines.join("").slice(-2000)}`);

  // One loop reloading discovery every iteration: a restarting
  // daemon first leaves a stale endpoint behind (dead port), then
  // publishes its own; health must answer for the CURRENT endpoint.
  // Discovery is also published just before the server accepts, so
  // a single health probe is not trusted either.
  const found: { endpoint: Discovery["endpoint"]; client: DaemonClient | null } = {
    endpoint: null,
    client: null,
  };
  let probedBaseUrl = "";
  try {
    await waitFor("daemon discovery/health", 20_000, async () => {
      if (exited) throw fail("daemon exited before becoming healthy");
      let loaded: Discovery;
      try {
        loaded = await loadDiscovery(workspaceDir);
      } catch {
        return false;
      }
      const endpoint = loaded.endpoint;
      if (endpoint === null) return false;
      if (probedBaseUrl !== endpoint.baseUrl) {
        probedBaseUrl = endpoint.baseUrl;
        const token = await readFile(endpoint.tokenFile, "utf8");
        found.client = new DaemonClient(endpoint.baseUrl, token.trim(), { timeoutMs: 5_000 });
      }
      try {
        const health = await (found.client as DaemonClient).health(1_000);
        if (health.ok === true && health.workspace_id === endpoint.workspaceId) {
          found.endpoint = endpoint;
          return true;
        }
        return false;
      } catch {
        return false;
      }
    });
  } catch (err) {
    child.kill("SIGKILL");
    throw err;
  }
  if (found.endpoint === null || found.client === null) {
    throw fail("daemon discovery has no healthy endpoint");
  }
  const endpoint = found.endpoint;
  const client = found.client;

  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    if (exited || child.pid === undefined) return;
    child.kill(signal);
    const done = Promise.withResolvers<void>();
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    child.once("exit", () => {
      clearTimeout(timer);
      done.resolve();
    });
    await done.promise;
  };

  return {
    workspaceDir,
    workspaceId: endpoint.workspaceId,
    baseUrl: endpoint.baseUrl,
    pid: child.pid ?? -1,
    client,
    stop: () => stop("SIGTERM"),
    killHard: () => stop("SIGKILL"),
  };
}

/** Fresh DaemonClient for a handle's workspace, re-reading discovery. */
export async function clientForWorkspace(workspaceDir: string): Promise<DaemonClient> {
  const loaded = await loadDiscovery(workspaceDir);
  if (loaded.endpoint === null) throw new Error(`no daemon endpoint for ${workspaceDir}`);
  const token = await readFile(loaded.endpoint.tokenFile, "utf8");
  return new DaemonClient(loaded.endpoint.baseUrl, token.trim(), { timeoutMs: 5_000 });
}

/** Poll a condition until true or the deadline passes. */
export async function waitUntil(
  label: string,
  timeoutMs: number,
  check: () => boolean | Promise<boolean>,
): Promise<void> {
  await waitFor(label, timeoutMs, async () => (await check()) === true);
}

export async function removeWorkspace(workspaceDir: string): Promise<void> {
  await rm(workspaceDir, { recursive: true, force: true });
}

/**
 * Age a dead daemon's instance lock past the daemon's 30s stale
 * horizon by rewriting the owner record's started_at. Needed after
 * a hard kill (and after Node's Windows SIGTERM, which terminates
 * the process without Go-side cleanup): a fresh spawn otherwise
 * exits via the adopting-existing path until the lock goes stale.
 * The horizon logic itself is covered by the daemon's instance unit
 * tests; integration uses this to keep restart scenarios fast.
 */
export async function ageDaemonLock(workspaceDir: string, ageSeconds = 31): Promise<void> {
  const ownerPath = path.join(workspaceDir, ".tmp", "daemon", "instance.lock", "owner.json");
  const owner = JSON.parse(await readFile(ownerPath, "utf8")) as Record<string, unknown>;
  owner["started_at"] = new Date(Date.now() - ageSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  await writeFile(ownerPath, JSON.stringify(owner), "utf8");
}

/** Fresh scratch workspace under the repo's ignored .tmp/integration tree. */
export async function makeScratchWorkspace(prefix: string): Promise<string> {
  const scratchRoot = path.join(repoRoot(), ".tmp", "integration");
  await mkdir(scratchRoot, { recursive: true });
  return mkdtemp(path.join(scratchRoot, prefix));
}
