// Real daemon lifecycle for the smoke harness: credential minting via the
// existing mint tool, detached per-workspace daemon processes, loopback
// session registration/heartbeat through the daemon's own API (the same
// routes the extension uses), and pid-verified teardown.
//
// Custody rules (mirroring the mint tool and daemon READMEs):
//   - the signing key is read by path only; minted JWTs are written
//     straight into each run-owned daemon home's credentials.json and
//     never reach stdout, this process's variables-as-text, or evidence.
//   - only the mint summary (kid / workspace / expiry) is captured.

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { sleep } from "./rest.js";

export interface MintSummary {
  kid: string | null;
  summary: string;
}

export function daemonExeName(): string {
  return process.platform === "win32" ? "tc-daemon.exe" : "tc-daemon";
}

/** Resolve a daemon binary: build fresh with Go when available, else the
 *  prebuilt binary under .tmp/bin. Returns { path, kind } where kind is
 *  "built" | "prebuilt" and is recorded (basename only) in the manifest. */
export function resolveDaemonBinary(
  repoRoot: string,
  goExe: string | null,
  outDir: string,
): { binary: string; kind: string } {
  if (goExe) {
    mkdirSync(outDir, { recursive: true });
    const built = path.join(outDir, daemonExeName());
    const res = spawnSync(goExe, ["build", "-o", built, "./cmd/daemon"], {
      cwd: path.join(repoRoot, "daemon"),
      encoding: "utf8",
      timeout: 300_000,
    });
    if (res.status === 0 && existsSync(built)) return { binary: built, kind: "built" };
    throw new Error(
      `daemon build failed (go=${goExe}): ${(res.stderr ?? "").slice(0, 400) || `exit ${String(res.status)}`}`,
    );
  }
  const prebuilt = path.join(repoRoot, ".tmp", "bin", daemonExeName());
  if (existsSync(prebuilt)) return { binary: prebuilt, kind: "prebuilt" };
  throw new Error(
    "smoke harness: no Go toolchain and no prebuilt daemon at .tmp/bin; " +
      "install Go into .tmp/tools/go or build daemon/cmd/daemon first",
  );
}

/** Write a fresh credential-store skeleton (public values only) so the
 *  mint tool's -out update has URL/key fields to preserve. */
export function writeCredentialSkeleton(
  credPath: string,
  supabaseUrl: string,
  publishableKey: string,
): void {
  mkdirSync(path.dirname(credPath), { recursive: true });
  const skeleton = {
    supabase_url: supabaseUrl,
    supabase_api_key: publishableKey,
    workspaces: {},
  };
  writeFileSync(credPath, `${JSON.stringify(skeleton, null, 2)}\n`, { mode: 0o600 });
}

/** Mint a workspace-scoped JWT straight into the run-owned credential
 *  store via the existing mint tool. The token never enters this process. */
export function mintIntoStore(opts: {
  goExe: string | null;
  repoRoot: string;
  signingKeyPath: string;
  workspaceId: string;
  credPath: string;
  days: number;
}): MintSummary {
  if (!opts.goExe) {
    throw new Error("smoke harness: Go toolchain required for mint-token (none resolved)");
  }
  if (!existsSync(opts.signingKeyPath)) {
    throw new Error(`smoke harness: signing key not found at ${opts.signingKeyPath}`);
  }
  const res = spawnSync(
    opts.goExe,
    [
      "run",
      ".",
      "-key",
      opts.signingKeyPath,
      "-workspace",
      opts.workspaceId,
      "-days",
      String(opts.days),
      "-out",
      opts.credPath,
    ],
    {
      cwd: path.join(opts.repoRoot, "supabase", "tools", "mint-token"),
      encoding: "utf8",
      timeout: 300_000,
    },
  );
  if (res.status !== 0) {
    throw new Error(
      `mint-token failed exit=${String(res.status)}: ${(res.stderr ?? "").slice(0, 400)}`,
    );
  }
  // Only the stderr summary shape (kid/workspace/expiry/credential_file)
  // is log-safe; stdout is discarded unread (with -out it stays empty).
  const safeLines = String(res.stderr ?? "")
    .split(/\r?\n/)
    .filter((line) => /kid=|workspace|exp|expir|credential_file=/.test(line) && !line.includes("eyJ"));
  const kidMatch = safeLines.join("\n").match(/kid=([^\s]+)/);
  const summary = safeLines.join("; ").replace(/credential_file=\S+/g, "credential_file=<run-owned>").slice(0, 300);
  return { kid: kidMatch?.[1] ?? null, summary };
}

export async function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    server.close(() => resolve(port));
  });
  return promise;
}

/** Prepare a run-owned workspace folder whose daemon identity IS the
 *  harness workspace id (UUID-shaped, as the daemon requires). */
export function prepareWorkspaceDir(workspaceDir: string, workspaceId: string): void {
  const stateDir = path.join(workspaceDir, ".tmp", "daemon");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(stateDir, "workspace-id"), `${workspaceId}\n`, { mode: 0o600 });
}

export interface SpawnedDaemon {
  pid: number;
  port: number;
  baseUrl: string;
}

/** Spawn a real daemon detached (survives this CLI's exit) with stdio in
 *  the run log file. Credentials come from the run-owned TC_HOME store;
 *  no TC_SUPABASE_* env is set, proving the store path. */
export function spawnDaemon(opts: {
  binary: string;
  workspaceDir: string;
  homeDir: string;
  port: number;
  logPath: string;
}): SpawnedDaemon {
  mkdirSync(path.dirname(opts.logPath), { recursive: true });
  const logFd = openSync(opts.logPath, "a");
  const env: Record<string, string | undefined> = { ...process.env };
  delete env["TC_SUPABASE_URL"];
  delete env["TC_SUPABASE_API_KEY"];
  delete env["TC_SUPABASE_ACCESS_TOKEN"];
  env["TC_HOME"] = opts.homeDir;
  env["TC_WORKSPACE_DIR"] = opts.workspaceDir;
  env["TC_DAEMON_LISTEN_ADDR"] = `127.0.0.1:${opts.port}`;
  const child = spawn(opts.binary, [], {
    cwd: opts.workspaceDir,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
  });
  closeSync(logFd);
  child.unref();
  if (child.pid === undefined) throw new Error("daemon spawn failed: no pid");
  return { pid: child.pid, port: opts.port, baseUrl: `http://127.0.0.1:${opts.port}` };
}

export function daemonLocalToken(workspaceDir: string): string {
  const tokenPath = path.join(workspaceDir, ".tmp", "daemon", "token");
  return readFileSync(tokenPath, "utf8").trim();
}

export async function daemonCall(
  baseUrl: string,
  token: string,
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = { raw: text.slice(0, 200) };
    }
  }
  return { status: res.status, body: parsed };
}

/** Poll the daemon health endpoint until ok and bound to our workspace. */
export async function waitDaemonHealthy(opts: {
  workspaceDir: string;
  baseUrl: string;
  workspaceId: string;
  timeoutMs: number;
}): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs;
  let last = "";
  for (;;) {
    const tokenPath = path.join(opts.workspaceDir, ".tmp", "daemon", "token");
    if (existsSync(tokenPath)) {
      try {
        const token = daemonLocalToken(opts.workspaceDir);
        const r = await daemonCall(opts.baseUrl, token, "GET", "/health");
        const body = r.body as { ok?: unknown; workspace_id?: unknown } | null;
        if (r.status === 200 && body?.ok === true && body?.workspace_id === opts.workspaceId) {
          return;
        }
        last = `health HTTP ${r.status}`;
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`daemon health not ready for workspace ${opts.workspaceId}: ${last}`);
    }
    await sleep(1000);
  }
}

export interface RegisteredAgent {
  agentId: string;
  sessionId: string;
  status: string;
  lastHeartbeatAt: string | null;
}

/** Register a main session through the daemon's own loopback API — the
 *  same registration reality the extension performs (agents row upsert +
 *  transport session registry) — then heartbeat it once. */
export async function registerMainSession(opts: {
  baseUrl: string;
  token: string;
  sessionId: string;
}): Promise<RegisteredAgent> {
  const reg = await daemonCall(opts.baseUrl, opts.token, "POST", "/agents/register", {
    session_id: opts.sessionId,
    role: "main",
  });
  if (reg.status !== 200) {
    throw new Error(`daemon /agents/register HTTP ${reg.status}`);
  }
  const row = reg.body as {
    agent_id?: unknown;
    session_id?: unknown;
    status?: unknown;
    last_heartbeat_at?: unknown;
  } | null;
  const beat = await daemonCall(opts.baseUrl, opts.token, "POST", "/agents/heartbeat", {
    session_id: opts.sessionId,
  });
  if (beat.status !== 200) {
    throw new Error(`daemon /agents/heartbeat HTTP ${beat.status}`);
  }
  const beatRow = beat.body as {
    agent_id?: unknown;
    session_id?: unknown;
    status?: unknown;
    last_heartbeat_at?: unknown;
  } | null;
  const pick = beatRow?.agent_id ? beatRow : row;
  return {
    agentId: String(pick?.agent_id ?? ""),
    sessionId: String(pick?.session_id ?? opts.sessionId),
    status: String(pick?.status ?? ""),
    lastHeartbeatAt:
      typeof pick?.last_heartbeat_at === "string" ? pick.last_heartbeat_at : null,
  };
}

export function readOwnerPid(workspaceDir: string): number | null {
  const ownerPath = path.join(workspaceDir, ".tmp", "daemon", "instance.lock", "owner.json");
  if (!existsSync(ownerPath)) return null;
  try {
    const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { pid?: unknown };
    return typeof owner.pid === "number" ? owner.pid : null;
  } catch {
    return null;
  }
}

export async function portAccepts(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = net.connect({ host: "127.0.0.1", port });
  const done = (value: boolean): void => {
    socket.destroy();
    resolve(value);
  };
  socket.once("connect", () => done(true));
  socket.once("error", () => done(false));
  setTimeout(() => done(false), 2000).unref?.();
  return promise;
}

/** Stop exactly the daemon recorded in the manifest, after verifying the
 *  pid against the daemon's own lock file. Refuses foreign pids. */
export async function stopDaemon(opts: {
  pid: number | null;
  port: number | null;
  workspaceDir: string;
}): Promise<string> {
  if (opts.pid === null) return "no-pid-recorded";
  const ownerPid = readOwnerPid(opts.workspaceDir);
  if (ownerPid !== null && ownerPid !== opts.pid) {
    return `refused: lock-owner pid ${ownerPid} != manifest pid ${opts.pid}`;
  }
  if (process.platform === "win32") {
    const res = spawnSync("taskkill", ["/PID", String(opts.pid), "/F"], {
      stdio: "ignore",
      timeout: 30_000,
    });
    if (res.status !== 0) return `taskkill exit ${String(res.status)} (pid may already be gone)`;
  } else {
    try {
      process.kill(opts.pid, "SIGTERM");
    } catch {
      return "signal failed (pid may already be gone)";
    }
  }
  if (opts.port !== null) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (!(await portAccepts(opts.port))) return "stopped";
      await sleep(500);
    }
    return "port still accepting after kill";
  }
  return "stopped";
}
