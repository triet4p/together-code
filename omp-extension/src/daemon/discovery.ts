// Discovery of the per-workspace daemon from its state directory.
//
// The daemon owns `<workspace>/.tmp/daemon/`:
//   - `workspace-id`   stable workspace UUID, minted once by the daemon
//   - `endpoint.json`  {listen_addr, base_url, token_file, workspace_id}
//   - `token`          loopback bearer token (path named by endpoint.json)
//
// This module only reads and validates. It never writes identity state:
// a corrupt or mismatched file is a loud error, never a silently minted
// replacement workspace.
import { readFile } from "node:fs/promises";
import path from "node:path";

export type DiscoveryErrorKind =
  | "corrupt-identity"
  | "workspace-mismatch"
  | "invalid-endpoint"
  | "invalid-token-path"
  | "missing-token";

export class DiscoveryError extends Error {
  readonly kind: DiscoveryErrorKind;
  constructor(kind: DiscoveryErrorKind, message: string) {
    super(message);
    this.name = "DiscoveryError";
    this.kind = kind;
  }
}

export interface Endpoint {
  listenAddr: string;
  baseUrl: string;
  port: number;
  tokenFile: string;
  workspaceId: string;
}

export interface Discovery {
  workspaceDir: string;
  stateDir: string;
  /** Valid workspace id from the identity file, or null when absent. */
  identityWorkspaceId: string | null;
  /** Parsed endpoint document, or null when no daemon has published one. */
  endpoint: Endpoint | null;
}

export function stateDirFor(workspaceDir: string): string {
  return path.join(workspaceDir, ".tmp", "daemon");
}

export function identityFileFor(workspaceDir: string): string {
  return path.join(stateDirFor(workspaceDir), "workspace-id");
}

/** Mirrors the daemon's identity validation: 8-4-4-4-12 hex UUID shape. */
export function isWorkspaceId(value: string): boolean {
  if (value.length !== 36) return false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (ch !== "-") return false;
    } else if (!/[0-9a-fA-F]/.test(ch)) {
      return false;
    }
  }
  return true;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

function parseListenAddr(addr: string): { host: string; port: number } {
  const idx = addr.lastIndexOf(":");
  if (idx <= 0) {
    throw new DiscoveryError(
      "invalid-endpoint",
      `endpoint listen_addr is not host:port: ${addr}`,
    );
  }
  const host = addr.slice(0, idx).replace(/^\[|\]$/g, "");
  const port = Number(addr.slice(idx + 1));
  if (!isLoopbackHost(host)) {
    throw new DiscoveryError(
      "invalid-endpoint",
      `endpoint listen_addr host is not loopback: ${host}`,
    );
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DiscoveryError(
      "invalid-endpoint",
      `endpoint listen_addr port is invalid: ${addr}`,
    );
  }
  return { host, port };
}

/**
 * Validate a parsed endpoint.json object. `workspaceDir` is the absolute
 * workspace folder; the token file must resolve inside it so a forged
 * discovery document cannot point the bearer at an unrelated file.
 */
export function validateEndpoint(
  raw: unknown,
  workspaceDir: string,
): Endpoint {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DiscoveryError("invalid-endpoint", "endpoint.json is not an object");
  }
  const obj = raw as Record<string, unknown>;
  const listenAddr = obj["listen_addr"];
  const baseUrl = obj["base_url"];
  const tokenFile = obj["token_file"];
  const workspaceId = obj["workspace_id"];
  if (
    typeof listenAddr !== "string" ||
    typeof baseUrl !== "string" ||
    typeof tokenFile !== "string" ||
    typeof workspaceId !== "string"
  ) {
    throw new DiscoveryError(
      "invalid-endpoint",
      "endpoint.json missing listen_addr/base_url/token_file/workspace_id strings",
    );
  }
  if (!isWorkspaceId(workspaceId)) {
    throw new DiscoveryError(
      "invalid-endpoint",
      `endpoint workspace_id is not a valid workspace id: ${workspaceId}`,
    );
  }
  const { port } = parseListenAddr(listenAddr);

  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new DiscoveryError("invalid-endpoint", `endpoint base_url unparseable: ${baseUrl}`);
  }
  if (url.protocol !== "http:") {
    throw new DiscoveryError("invalid-endpoint", `endpoint base_url is not http: ${baseUrl}`);
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new DiscoveryError(
      "invalid-endpoint",
      `endpoint base_url host is not loopback: ${url.hostname}`,
    );
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new DiscoveryError(
      "invalid-endpoint",
      "endpoint base_url carries credentials/query/fragment",
    );
  }
  if (url.pathname !== "" && url.pathname !== "/") {
    throw new DiscoveryError(
      "invalid-endpoint",
      `endpoint base_url has unexpected path: ${url.pathname}`,
    );
  }
  const urlPort = url.port === "" ? 80 : Number(url.port);
  if (urlPort !== port) {
    throw new DiscoveryError(
      "invalid-endpoint",
      `endpoint base_url port ${urlPort} does not match listen_addr port ${port}`,
    );
  }

  const absToken = path.isAbsolute(tokenFile)
    ? path.resolve(tokenFile)
    : path.resolve(workspaceDir, tokenFile);
  const rel = path.relative(path.resolve(workspaceDir), absToken);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new DiscoveryError(
      "invalid-token-path",
      `endpoint token_file escapes the workspace folder: ${tokenFile}`,
    );
  }

  return { listenAddr, baseUrl: baseUrl.replace(/\/$/, ""), port, tokenFile: absToken, workspaceId };
}

/** Read the daemon-owned identity file. Null when absent; loud when corrupt. */
export async function readIdentityWorkspaceId(
  workspaceDir: string,
): Promise<string | null> {
  const file = identityFileFor(workspaceDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const id = text.trim();
  if (!isWorkspaceId(id)) {
    throw new DiscoveryError(
      "corrupt-identity",
      `workspace identity file is corrupt (expected a workspace id): ${file}`,
    );
  }
  return id;
}

export async function readTokenFile(tokenFile: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(tokenFile, "utf8");
  } catch (err) {
    throw new DiscoveryError(
      "missing-token",
      `cannot read daemon token file ${tokenFile}: ${(err as Error).message}`,
    );
  }
  const token = text.trim();
  if (token === "") {
    throw new DiscoveryError("missing-token", `daemon token file is empty: ${tokenFile}`);
  }
  return token;
}

/**
 * Load and cross-check workspace identity + endpoint discovery.
 * Throws DiscoveryError on corrupt state or identity mismatch; returns
 * null endpoint when the daemon has never published one (spawn-worthy).
 */
export async function loadDiscovery(workspaceDir: string): Promise<Discovery> {
  const absWorkspace = path.resolve(workspaceDir);
  const stateDir = stateDirFor(absWorkspace);
  const identityWorkspaceId = await readIdentityWorkspaceId(absWorkspace);

  let endpoint: Endpoint | null = null;
  const endpointPath = path.join(stateDir, "endpoint.json");
  let rawText: string | null = null;
  try {
    rawText = await readFile(endpointPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (rawText !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new DiscoveryError(
        "invalid-endpoint",
        `endpoint.json is not valid JSON: ${endpointPath}`,
      );
    }
    endpoint = validateEndpoint(parsed, absWorkspace);
  }

  if (
    identityWorkspaceId !== null &&
    endpoint !== null &&
    identityWorkspaceId !== endpoint.workspaceId
  ) {
    throw new DiscoveryError(
      "workspace-mismatch",
      `discovered workspace mismatch: identity file ${identityWorkspaceId} != endpoint ${endpoint.workspaceId}`,
    );
  }

  return { workspaceDir: absWorkspace, stateDir, identityWorkspaceId, endpoint };
}
