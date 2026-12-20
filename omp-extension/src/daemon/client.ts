// Authenticated loopback client for the per-workspace daemon.
//
// Every endpoint (health included) requires `Authorization: Bearer
// <daemon token>`. The token is held in memory only and never logged;
// errors carry status + the daemon's generic error string, never the
// credential.

export interface HealthPayload {
  ok: boolean;
  pid?: number;
  workspace_id?: string;
  status?: string;
  started_at?: string;
  listen_addr?: string;
  components?: Record<string, string>;
  [key: string]: unknown;
}

export interface AgentRow {
  id?: number;
  workspace_id?: string;
  agent_id?: string;
  role?: string;
  session_id?: string | null;
  status?: string;
  [key: string]: unknown;
}

export class DaemonHttpError extends Error {
  readonly status: number;
  constructor(status: number, operation: string, detail: string) {
    super(`daemon ${operation} failed: HTTP ${status} ${detail}`.trim());
    this.name = "DaemonHttpError";
    this.status = status;
  }
}

export class DaemonUnreachableError extends Error {
  constructor(operation: string, cause: unknown) {
    super(
      `daemon ${operation} unreachable: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "DaemonUnreachableError";
  }
}

/** Returned when a healthy listener answers for the wrong workspace. */
export class WorkspaceMismatchError extends Error {
  constructor(expected: string, actual: string) {
    super(`daemon workspace mismatch: expected ${expected}, health reports ${actual}`);
    this.name = "WorkspaceMismatchError";
  }
}

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export interface DaemonClientOptions {
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
}

export class DaemonClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchImpl;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, token: string, opts: DaemonClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  private async request<T>(
    operation: string,
    method: "GET" | "POST",
    route: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (err) {
      throw new DaemonUnreachableError(operation, err);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let parsed: unknown = null;
    if (text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const detail =
        parsed !== null &&
        typeof parsed === "object" &&
        "error" in (parsed as Record<string, unknown>) &&
        typeof (parsed as Record<string, unknown>)["error"] === "string"
          ? String((parsed as Record<string, unknown>)["error"])
          : "";
      throw new DaemonHttpError(res.status, operation, detail);
    }
    return parsed as T;
  }

  async health(timeoutMs?: number): Promise<HealthPayload> {
    return this.request<HealthPayload>("health", "GET", "/health", undefined, timeoutMs);
  }

  async registerAgent(input: {
    sessionId: string;
    role: string;
    workspaceId?: string;
    agentId?: string;
  }): Promise<AgentRow> {
    const body: Record<string, unknown> = {
      session_id: input.sessionId,
      role: input.role,
    };
    if (input.workspaceId !== undefined) body["workspace_id"] = input.workspaceId;
    if (input.agentId !== undefined) body["agent_id"] = input.agentId;
    return this.request<AgentRow>("register agent", "POST", "/agents/register", body);
  }

  async registerSession(input: {
    sessionId: string;
    role: string;
  }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("register session", "POST", "/sessions/register", {
      session_id: input.sessionId,
      role: input.role,
    });
  }
}

export interface ValidatedHealth {
  workspaceId: string;
  pid: number | null;
  startedAt: string | null;
}

/**
 * Validate a health payload against the expected workspace. Health
 * adopts only the correct workspace: `ok` must be true and, when an
 * expected id is known (identity file / endpoint document), the health
 * workspace must match it exactly.
 */
export function validateHealth(
  health: HealthPayload,
  expectedWorkspaceId: string | null,
): ValidatedHealth {
  if (health.ok !== true) {
    throw new Error("daemon health payload does not report ok=true");
  }
  const ws = health.workspace_id;
  if (typeof ws !== "string" || ws === "") {
    throw new Error("daemon health payload is missing workspace_id");
  }
  if (expectedWorkspaceId !== null && ws !== expectedWorkspaceId) {
    throw new WorkspaceMismatchError(expectedWorkspaceId, ws);
  }
  return {
    workspaceId: ws,
    pid: typeof health.pid === "number" ? health.pid : null,
    startedAt: typeof health.started_at === "string" ? health.started_at : null,
  };
}
