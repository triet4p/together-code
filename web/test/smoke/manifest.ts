// Run manifest for one live smoke run.
//
// The manifest is the teardown authority: fixture-down deletes EXACTLY the
// ids recorded here and nothing else. It lives under the gitignored runs
// root (<repo>/.tmp/smoke/<run_id>/manifest.json) and may therefore hold
// the fixture users' passwords — the operator reads them there to sign in
// on the phone. Manifest contents are never printed wholesale and never
// copied into evidence; summaries print ids/labels only.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export type WorkspaceKey = "a" | "b";

export interface DaemonEntry {
  pid: number | null;
  port: number | null;
  baseUrl: string | null;
  homeDir: string;
  workspaceDir: string;
  logPath: string;
}

export interface WorkspaceEntry {
  id: string;
  displayName: string;
  daemon: DaemonEntry;
  mainSessionId: string;
  mainAgentId: string | null;
}

export interface RunUser {
  id: string;
  email: string;
  password: string;
}

export interface SeededTask {
  id: number;
  workspaceKey: WorkspaceKey;
  kind: string;
  title: string;
}

export interface GuardCounts {
  workspaces: number | null;
  workspaceOwners: number | null;
  agents: number | null;
  tasks: number | null;
  questions: number | null;
  inbox: number | null;
}

export interface SmokeManifest {
  runId: string;
  createdAt: string;
  phase: string;
  supabaseOrigin: string;
  workspaces: Record<WorkspaceKey, WorkspaceEntry>;
  users: { owner: RunUser; other: RunUser };
  seeded: { plans: number[]; tasks: SeededTask[] };
  guardsBefore: GuardCounts;
  envLocal: { preexisting: boolean; sha256: string | null };
  daemonBinaryKind: string | null;
  daemonBinaryName: string | null;
  mint: Record<WorkspaceKey, { kid: string | null; summary: string } | null>;
}

export function newRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  return `smoke-${stamp}-${randomBytes(4).toString("hex")}`;
}

export function runsRoot(repoRoot: string): string {
  return path.join(repoRoot, ".tmp", "smoke");
}

const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function runDir(repoRoot: string, runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`smoke harness: refusing malformed run id "${runId}"`);
  }
  const dir = path.join(runsRoot(repoRoot), runId);
  // Containment check: the resolved dir must stay under the runs root.
  const root = path.resolve(runsRoot(repoRoot));
  if (!path.resolve(dir).startsWith(root + path.sep)) {
    throw new Error("smoke harness: run dir escapes the runs root");
  }
  return dir;
}

export function manifestPath(repoRoot: string, runId: string): string {
  return path.join(runDir(repoRoot, runId), "manifest.json");
}

export function loadManifest(repoRoot: string, runId: string): SmokeManifest {
  const file = manifestPath(repoRoot, runId);
  if (!existsSync(file)) {
    throw new Error(`smoke harness: no manifest for run "${runId}" at ${file}; nothing was touched`);
  }
  return JSON.parse(readFileSync(file, "utf8")) as SmokeManifest;
}

export function saveManifest(repoRoot: string, manifest: SmokeManifest): void {
  const dir = runDir(repoRoot, manifest.runId);
  mkdirSync(dir, { recursive: true });
  const file = manifestPath(repoRoot, manifest.runId);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
