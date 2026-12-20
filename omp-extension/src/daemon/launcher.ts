// Daemon ensure: adopt a healthy daemon or spawn exactly one.
//
// Convergence protocol (same workspace, any number of OMP processes):
//   1. Probe discovery: validate endpoint.json + identity file, read the
//      token file, GET /health. A healthy reply for the correct workspace
//      is adopted — no spawn.
//   2. Otherwise spawn the built daemon detached (serialized in-process
//      and via a cross-process lock directory, then rechecked by probing
//      again). The daemon's own single-instance lock is the final arbiter:
//      a spawned duplicate exits cleanly and the winner serves everyone.
//   3. Corrupt discovery, workspace mismatch, or auth failure is a loud
//      error — never a spawn over suspicious state, never a new identity.
import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  DaemonClient,
  DaemonHttpError,
  DaemonUnreachableError,
  WorkspaceMismatchError,
  validateHealth,
  type FetchImpl,
  type HealthPayload,
  type ValidatedHealth,
} from "./client.js";
import {
  DiscoveryError,
  loadDiscovery,
  readTokenFile,
  stateDirFor,
} from "./discovery.js";

export type Logger = (message: string, fields?: Record<string, unknown>) => void;

export const defaultLogger: Logger = (message, fields) => {
  const suffix = fields ? ` ${JSON.stringify(fields)}` : "";
  process.stderr.write(`together-code ${message}${suffix}\n`);
};

export interface DaemonConnection {
  workspaceId: string;
  baseUrl: string;
  /** Daemon pid from health, when reported. */
  pid: number | null;
  /** Daemon start instant from health (`started_at`), when reported. */
  startedAt: string | null;
  /** True when this call spawned the daemon binary. */
  spawned: boolean;
  health: HealthPayload;
  client: DaemonClient;
}

export interface SpawnRequest {
  binary: string;
  workspaceDir: string;
  stateDir: string;
  logPath: string;
  env: Record<string, string | undefined>;
}

export type Spawner = (req: SpawnRequest) => Promise<void>;

export interface EnsureOptions {
  spawner?: Spawner;
  fetchImpl?: FetchImpl;
  logger?: Logger;
  healthTimeoutMs?: number;
  spawnTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Explicit daemon binary; overrides TC_DAEMON_BIN and defaults. */
  binary?: string;
}

const DAEMON_ENV_KEYS = [
  "TC_SUPABASE_URL",
  "TC_SUPABASE_API_KEY",
  "TC_SUPABASE_ACCESS_TOKEN",
  "TC_DAEMON_CONFIG",
  "TC_DAEMON_LISTEN_ADDR",
  "TC_DAEMON_TOKEN_PATH",
] as const;

/** Resolve the daemon binary: explicit option, TC_DAEMON_BIN, then defaults. */
export function resolveDaemonBinary(
  workspaceDir: string,
  opts: { binary?: string; env?: Record<string, string | undefined> } = {},
): string {
  const env = opts.env ?? process.env;
  const fromEnv = opts.binary ?? env["TC_DAEMON_BIN"];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return path.isAbsolute(fromEnv) ? fromEnv : path.resolve(workspaceDir, fromEnv);
  }
  const exe = process.platform === "win32" ? "tc-daemon.exe" : "tc-daemon";
  return path.join(workspaceDir, ".tmp", "bin", exe);
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** Default spawner: detached daemon with output appended to daemon.log. */
export const defaultSpawner: Spawner = async (req) => {
  const fd = openSync(req.logPath, "a");
  const child = spawn(req.binary, ["-workspace", req.workspaceDir], {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: req.env,
    windowsHide: true,
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  child.once("spawn", resolve);
  child.once("error", reject);
  await promise;
  child.unref();
};

function childEnv(workspaceDir: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  env["TC_WORKSPACE_DIR"] = workspaceDir;
  for (const key of DAEMON_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

// --- in-process serialization (per workspace) -----------------------------

const chains = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  chains.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

// --- cross-process ensure lock -------------------------------------------

interface LockOwner {
  pid: number;
  token: string;
  started_at: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireEnsureLock(
  stateDir: string,
  timeoutMs: number,
): Promise<() => Promise<void>> {
  const lockDir = path.join(stateDir, "ensure.lock.d");
  const ownerPath = path.join(lockDir, "owner.json");
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await mkdir(lockDir);
      await writeFile(
        ownerPath,
        JSON.stringify({ pid: process.pid, token, started_at: Date.now() }),
        "utf8",
      );
      return async () => {
        try {
          const raw = await readFile(ownerPath, "utf8");
          const owner = JSON.parse(raw) as LockOwner;
          if (owner.token === token) await rm(lockDir, { recursive: true, force: true });
        } catch {
          // Lock already gone (e.g. broken as stale); nothing to release.
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    // Contended: break the lock only when its owner is provably gone.
    let stale = false;
    try {
      const owner = JSON.parse(await readFile(ownerPath, "utf8")) as LockOwner;
      stale = !pidAlive(owner.pid) || Date.now() - owner.started_at > 30_000;
    } catch {
      stale = true; // Unreadable owner (partial write): treat as stale.
    }
    if (stale) {
      await rm(lockDir, { recursive: true, force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out acquiring daemon ensure lock in ${stateDir}`);
    }
    await delay(100);
  }
}

// --- probe / ensure --------------------------------------------------------

interface ProbeDeps {
  fetchImpl?: FetchImpl;
  healthTimeoutMs: number;
}

/**
 * Probe discovery + health. Returns a connection when a healthy daemon
 * for the discovered workspace answers; null when no usable endpoint is
 * published yet (spawn-worthy); throws on corrupt/mismatched state or
 * auth failure.
 */
async function probe(
  workspaceDir: string,
  deps: ProbeDeps,
): Promise<DaemonConnection | null> {
  const discovery = await loadDiscovery(workspaceDir);
  if (discovery.endpoint === null) return null;
  const token = await readTokenFile(discovery.endpoint.tokenFile);
  // The health deadline is per-call (client.health below); the client's
  // own default must govern register/tool writes, whose cold-daemon
  // upstream waits routinely exceed a health probe's budget.
  const client = new DaemonClient(discovery.endpoint.baseUrl, token, {
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const expected = discovery.identityWorkspaceId ?? discovery.endpoint.workspaceId;
  let health: HealthPayload;
  try {
    health = await client.health(deps.healthTimeoutMs);
  } catch (err) {
    if (err instanceof DaemonUnreachableError) return null; // stale endpoint, daemon down
    if (err instanceof DaemonHttpError && err.status === 401) {
      throw new Error(
        `daemon rejected the discovered token (401) for workspace ${expected}; ` +
          "identity/token state is inconsistent, refusing to spawn over it",
      );
    }
    throw err;
  }
  let validated: ValidatedHealth;
  try {
    validated = validateHealth(health, expected);
  } catch (err) {
    if (err instanceof WorkspaceMismatchError) {
      throw new DiscoveryError("workspace-mismatch", err.message);
    }
    throw err;
  }
  return {
    workspaceId: validated.workspaceId,
    baseUrl: discovery.endpoint.baseUrl,
    pid: validated.pid,
    startedAt: validated.startedAt,
    spawned: false,
    health,
    client,
  };
}

/**
 * Ensure one healthy daemon for `workspaceDir` and return its connection.
 * Safe to call concurrently from any number of processes: spawns are
 * serialized and rechecked, and healthy instances are adopted via health.
 */
export function ensureDaemon(
  workspaceDir: string,
  opts: EnsureOptions = {},
): Promise<DaemonConnection> {
  const ws = path.resolve(workspaceDir);
  return serialized(ws, () => ensureDaemonLocked(ws, opts));
}

async function ensureDaemonLocked(
  workspaceDir: string,
  opts: EnsureOptions,
): Promise<DaemonConnection> {
  const logger = opts.logger ?? defaultLogger;
  const healthTimeoutMs = opts.healthTimeoutMs ?? 2_000;
  const spawnTimeoutMs = opts.spawnTimeoutMs ?? 20_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 150;
  const stateDir = stateDirFor(workspaceDir);
  await mkdir(stateDir, { recursive: true });

  const release = await acquireEnsureLock(stateDir, spawnTimeoutMs);
  try {
    const deps: ProbeDeps = {
      healthTimeoutMs,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    };
    const adopted = await probe(workspaceDir, deps);
    if (adopted !== null) {
      logger("daemon adopted", {
        workspace_id: adopted.workspaceId,
        pid: adopted.pid,
        base_url: adopted.baseUrl,
      });
      return adopted;
    }

    const binary = resolveDaemonBinary(workspaceDir, {
      ...(opts.binary !== undefined ? { binary: opts.binary } : {}),
    });
    if (opts.spawner === undefined && !(await exists(binary))) {
      throw new Error(
        `daemon binary not found at ${binary}; build it (see omp-extension/README.md) ` +
          "or set TC_DAEMON_BIN",
      );
    }
    const logPath = path.join(stateDir, "daemon.log");
    logger("daemon spawn starting", { binary, workspace: workspaceDir });
    await (opts.spawner ?? defaultSpawner)({
      binary,
      workspaceDir,
      stateDir,
      logPath,
      env: childEnv(workspaceDir),
    });

    const deadline = Date.now() + spawnTimeoutMs;
    for (;;) {
      const conn = await probe(workspaceDir, deps);
      if (conn !== null) {
        logger("daemon spawned and adopted", {
          workspace_id: conn.workspaceId,
          pid: conn.pid,
          base_url: conn.baseUrl,
        });
        return { ...conn, spawned: true };
      }
      if (Date.now() > deadline) {
        throw new Error(
          `daemon did not become healthy within ${spawnTimeoutMs}ms after spawn; ` +
            `see daemon log ${logPath}`,
        );
      }
      await delay(pollIntervalMs);
    }
  } finally {
    await release();
  }
}
