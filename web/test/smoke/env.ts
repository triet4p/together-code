// Environment and repo-root discovery for the live phone smoke harness.
//
// Secrets are read by key NAME from gitignored files only:
//   - <repo>/supabase.env            (SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY,
//                                     SUPABASE_SECRET_KEY)
//   - <repo>/.tmp/tc-signing-key.jwk (daemon scoped-JWT signing key; the
//                                     private half never enters this process
//                                     output — the mint tool reads it by path)
// Values are never printed by this module or its callers.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface SmokeEnv {
  repoRoot: string;
  supabaseUrl: string;
  publishableKey: string;
  secretKey: string;
  signingKeyPath: string;
  goExe: string | null;
  ompBin: string;
}

function parseEnvFile(file: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length) : line;
    const eq = body.indexOf("=");
    if (eq < 0) continue;
    const key = body.slice(0, eq).trim();
    const value = body.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!values.has(key)) values.set(key, value);
  }
  return values;
}

/** Walk up from a starting directory looking for the repo-root marker. */
function walkUpForMarker(start: string, marker: string): string | null {
  let dir = path.resolve(start);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(path.join(dir, marker))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

export function findRepoRoot(): string {
  const override = process.env["SMOKE_REPO_ROOT"]?.trim();
  if (override) return path.resolve(override);
  const fromCwd = walkUpForMarker(process.cwd(), "supabase.env");
  if (fromCwd) return fromCwd;
  const fromFile = walkUpForMarker(path.dirname(fileURLToPath(import.meta.url)), "supabase.env");
  if (fromFile) return fromFile;
  throw new Error(
    "smoke harness: cannot locate repo root (no supabase.env found from cwd or from this file); " +
      "set SMOKE_REPO_ROOT or run from inside the checkout",
  );
}

function resolveGoExe(repoRoot: string): string | null {
  const override = process.env["SMOKE_GO"]?.trim();
  if (override) return override;
  const local = path.join(
    repoRoot,
    ".tmp",
    "tools",
    "go",
    "bin",
    process.platform === "win32" ? "go.exe" : "go",
  );
  if (existsSync(local)) return local;
  return "go"; // PATH lookup; spawn failure surfaces a clear error downstream
}

function resolveSigningKey(repoRoot: string): string {
  const override = process.env["SMOKE_SIGNING_KEY"]?.trim();
  if (override) return path.resolve(override);
  const primary = path.join(repoRoot, ".tmp", "tc-signing-key.jwk");
  if (existsSync(primary)) return primary;
  return path.join(repoRoot, ".keys", "tc-signing-key.jwk");
}

export function loadEnv(): SmokeEnv {
  const repoRoot = findRepoRoot();
  const envFile = path.join(repoRoot, "supabase.env");
  const values = parseEnvFile(envFile);
  const need = (key: string): string => {
    const value = values.get(key)?.trim() ?? "";
    if (!value) {
      throw new Error(`smoke harness: ${key} missing in supabase.env (gitignored operator file)`);
    }
    return value;
  };
  const supabaseUrl = need("SUPABASE_URL").replace(/\/+$/, "");
  return {
    repoRoot,
    supabaseUrl,
    publishableKey: need("SUPABASE_PUBLISHABLE_KEY"),
    secretKey: need("SUPABASE_SECRET_KEY"),
    signingKeyPath: resolveSigningKey(repoRoot),
    goExe: resolveGoExe(repoRoot),
    ompBin: process.env["SMOKE_OMP_BIN"]?.trim() || "omp",
  };
}

/** Public origin only (no path/query) — safe to print in summaries. */
export function supabaseOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "(invalid SUPABASE_URL)";
  }
}
