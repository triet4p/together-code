// Scoped-credential REST access and local daemon probes for the smoke run.
//
// Credentials are loaded strictly by environment-file NAME (the data-API
// URL and publishable key from `supabase.env`, the scoped token from
// `.tmp/scoped-token.txt`); values never reach traces, evidence, or
// console output. This client is only for owner actions the matrix
// authorizes out of band: seeding fixtures, answering a held question,
// inserting an inbox row, reading rows back, and deleting fixtures.

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";

export interface SmokeCredentials {
  dataApiBase: string;
  publishableKey: string;
  scopedToken: string;
  workspaceId: string;
}

export type Row = Record<string, unknown>;

/** Load credentials by name; returns the missing names instead of throwing values. */
export async function loadCredentials(repoRoot: string): Promise<
  { ok: true; credentials: SmokeCredentials } | { ok: false; missing: string[] }
> {
  const missing: string[] = [];
  let envText = "";
  try {
    envText = await readFile(path.join(repoRoot, "supabase.env"), "utf8");
  } catch {
    missing.push("supabase.env");
  }
  const values = new Map<string, string>();
  for (const line of envText.split(/\r?\n/)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (match !== null) values.set(match[1]!, match[2]!.trim());
  }
  const dataApi = values.get("SUPABASE_DATA_API") ?? "";
  const publishable = values.get("SUPABASE_PUBLISHABLE_KEY") ?? "";
  if (dataApi === "") missing.push("SUPABASE_DATA_API (supabase.env, by name)");
  if (publishable === "") missing.push("SUPABASE_PUBLISHABLE_KEY (supabase.env, by name)");

  let scopedToken = "";
  try {
    scopedToken = (await readFile(path.join(repoRoot, ".tmp/scoped-token.txt"), "utf8")).trim();
  } catch {
    /* reported below */
  }
  if (scopedToken === "") missing.push(".tmp/scoped-token.txt (scoped workspace token)");

  let workspaceId = process.env["TC_SMOKE_WORKSPACE_ID"] ?? "";
  if (workspaceId.trim() === "") {
    try {
      workspaceId = (await readFile(path.join(repoRoot, ".tmp/daemon/workspace-id"), "utf8")).trim();
    } catch {
      /* reported below */
    }
  }
  if (workspaceId.trim() === "") {
    missing.push("workspace id (.tmp/daemon/workspace-id or TC_SMOKE_WORKSPACE_ID)");
  }
  if (missing.length > 0) return { ok: false, missing };

  let base = dataApi.replace(/\/+$/, "");
  if (base.endsWith("/rest/v1")) base = base.slice(0, -"/rest/v1".length);
  return {
    ok: true,
    credentials: { dataApiBase: base, publishableKey: publishable, scopedToken, workspaceId: workspaceId.trim() },
  };
}

export class RestClient {
  private readonly base: string;
  private readonly headers: Record<string, string>;

  constructor(credentials: SmokeCredentials) {
    this.base = credentials.dataApiBase;
    this.headers = {
      apikey: credentials.publishableKey,
      Authorization: `Bearer ${credentials.scopedToken}`,
      "Content-Type": "application/json",
    };
  }

  private async call(
    method: string,
    table: string,
    query: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; rows: Row[]; text: string }> {
    const url = `${this.base}/rest/v1/${table}${query !== "" ? `?${query}` : ""}`;
    const headers: Record<string, string> = { ...this.headers };
    if (body !== undefined) headers["Prefer"] = "return=representation";
    const timeout = AbortSignal.timeout(30000);
    const response = await fetch(url, {
      method,
      headers,
      signal: timeout,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let rows: Row[] = [];
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) rows = parsed as Row[];
      else if (typeof parsed === "object" && parsed !== null) rows = [parsed as Row];
    } catch {
      /* non-JSON error bodies stay in `text`, never echoed by callers */
    }
    return { status: response.status, rows, text };
  }

  async insert(table: string, body: Record<string, unknown>): Promise<Row> {
    const result = await this.call("POST", table, "", body);
    if (result.status < 200 || result.status >= 300 || result.rows.length === 0) {
      throw new Error(`insert into ${table} failed (HTTP ${result.status})`);
    }
    return result.rows[0]!;
  }

  async select(table: string, query: string): Promise<Row[]> {
    const result = await this.call("GET", table, query);
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`select from ${table} failed (HTTP ${result.status})`);
    }
    return result.rows;
  }

  async patch(table: string, query: string, body: Record<string, unknown>): Promise<Row[]> {
    const result = await this.call("PATCH", table, query, body);
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`patch ${table} failed (HTTP ${result.status})`);
    }
    return result.rows;
  }

  async remove(table: string, query: string): Promise<number> {
    const result = await this.call("DELETE", table, query);
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`delete from ${table} failed (HTTP ${result.status})`);
    }
    return result.rows.length;
  }

  /** Rows for one primary key inside the workspace (0 or 1 expected). */
  async byId(table: string, workspaceId: string, id: number): Promise<Row | null> {
    const rows = await this.select(
      table,
      `workspace_id=eq.${encodeURIComponent(workspaceId)}&id=eq.${id}`,
    );
    return rows.length > 0 ? rows[0]! : null;
  }
}

export function query(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
}

/* ---- local daemon probes (loopback; bearer from the run's token file) ---- */

export interface DaemonEndpointInfo {
  baseUrl: string;
  port: number;
  token: string;
  pid: number | null;
}

export async function readIsolatedEndpoint(workspaceDir: string): Promise<DaemonEndpointInfo | null> {
  try {
    const raw = await readFile(path.join(workspaceDir, ".tmp/daemon/endpoint.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const baseUrl = String(parsed["base_url"] ?? "").replace(/\/$/, "");
    const tokenFile = String(parsed["token_file"] ?? "");
    const port = Number(String(parsed["listen_addr"] ?? "").split(":").pop());
    if (baseUrl === "" || tokenFile === "" || !Number.isInteger(port)) return null;
    const token = (await readFile(tokenFile, "utf8")).trim();
    if (token === "") return null;
    return { baseUrl, port, token, pid: null };
  } catch {
    return null;
  }
}

export interface DaemonHealth {
  status: number;
  ok: boolean;
  pid: number | null;
  workspaceId: string | null;
}

export async function daemonHealth(info: DaemonEndpointInfo): Promise<DaemonHealth> {
  try {
    const response = await fetch(`${info.baseUrl}/health`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(5000),
    });
    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      status: response.status,
      ok: response.status === 200,
      pid: typeof parsed["pid"] === "number" ? parsed["pid"] : null,
      workspaceId: typeof parsed["workspace_id"] === "string" ? parsed["workspace_id"] : null,
    };
  } catch {
    return { status: 0, ok: false, pid: null, workspaceId: null };
  }
}

/** Direct delivery poll as one session id (observation control, short hold). */
export async function daemonPoll(
  info: DaemonEndpointInfo,
  sessionId: string,
  timeoutMs: number,
): Promise<{ status: number; messages: unknown[]; timedOut: boolean }> {
  const response = await fetch(`${info.baseUrl}/messages/poll`, {
    method: "POST",
    headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId, timeout_ms: timeoutMs }),
    signal: AbortSignal.timeout(timeoutMs + 15000),
  });
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    status: response.status,
    messages: Array.isArray(parsed["messages"]) ? (parsed["messages"] as unknown[]) : [],
    timedOut: parsed["timed_out"] === true,
  };
}

/** True when nothing accepts connections on the port (bounded probe). */
export async function portIsDown(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = connect({ host: "127.0.0.1", port });
  const timer = setTimeout(() => {
    socket.destroy();
    resolve(true);
  }, 3000);
  socket.once("connect", () => {
    clearTimeout(timer);
    socket.destroy();
    resolve(false);
  });
  socket.once("error", () => {
    clearTimeout(timer);
    resolve(true);
  });
  return promise;
}

export function daemonTaskWritesBetween(workspaceDir: string, startIso: string, endIso: string): number {
  try {
    const text = readFileSync(path.join(workspaceDir, ".tmp/daemon/daemon.log"), "utf8");
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed["table"] !== "tasks" || parsed["msg"] !== "postgrest write ok") continue;
        const at = Date.parse(String(parsed["time"] ?? ""));
        if (Number.isFinite(at) && at >= Date.parse(startIso) && at <= Date.parse(endIso)) count += 1;
      } catch {
        /* ignore non-JSON log lines */
      }
    }
    return count;
  } catch {
    return -1;
  }
}
