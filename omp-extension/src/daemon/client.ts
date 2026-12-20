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

/** One tasks row as stored by the daemon proxy (evidence is references only). */
export interface TaskRow {
  id: number;
  workspace_id: string;
  plan_id: number | null;
  title: string;
  state: string;
  assignee_agent_id: string | null;
  blocked_reason: string | null;
  blocked_next_action: string | null;
  evidence_link: string | null;
  evidence_ref_id: string | null;
  evidence_digest: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface DependencyRow {
  id: number;
  workspace_id: string;
  task_id: number;
  depends_on_task_id: number;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface WorkspaceRow {
  id: string;
  display_name: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface PlanRow {
  id: number;
  workspace_id: string;
  title: string;
  status: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface InboxRow {
  id: number;
  workspace_id: string;
  target_agent_id: string | null;
  target_session_id: string | null;
  message: string;
  dedup_key: string;
  status: string;
  delivered_at: string | null;
  acked_at: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

/** Body for POST /tasks; only provided fields are sent. */
export interface CreateTaskBody {
  title: string;
  state?: string;
  plan_id?: number;
  assignee_agent_id?: string;
  blocked_reason?: string;
  blocked_next_action?: string;
  evidence_link?: string;
  evidence_ref_id?: string;
  evidence_digest?: string;
}

/** Body for PATCH /tasks/{id}; only provided fields are sent. */
export interface UpdateTaskBody {
  title?: string;
  state?: string;
  plan_id?: number;
  assignee_agent_id?: string;
  blocked_reason?: string;
  blocked_next_action?: string;
  evidence_link?: string;
  evidence_ref_id?: string;
  evidence_digest?: string;
}

export interface TaskListQuery {
  state?: string;
  assigneeAgentId?: string;
  planId?: number;
  limit?: number;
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
    method: "GET" | "POST" | "PATCH",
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

  async createTask(body: CreateTaskBody): Promise<TaskRow> {
    return this.request<TaskRow>("create task", "POST", "/tasks", body);
  }

  async listTasks(query: TaskListQuery = {}): Promise<{ tasks: TaskRow[] }> {
    const params = new URLSearchParams();
    if (query.state !== undefined) params.set("state", query.state);
    if (query.assigneeAgentId !== undefined) params.set("assignee_agent_id", query.assigneeAgentId);
    if (query.planId !== undefined) params.set("plan_id", String(query.planId));
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request<{ tasks: TaskRow[] }>("list tasks", "GET", `/tasks${qs === "" ? "" : `?${qs}`}`);
  }

  async getTask(id: number): Promise<TaskRow> {
    return this.request<TaskRow>("get task", "GET", `/tasks/${id}`);
  }

  async updateTask(id: number, body: UpdateTaskBody): Promise<TaskRow> {
    return this.request<TaskRow>("update task", "PATCH", `/tasks/${id}`, body);
  }

  async addDependency(taskId: number, dependsOnTaskId: number): Promise<DependencyRow> {
    return this.request<DependencyRow>("add dependency", "POST", `/tasks/${taskId}/dependencies`, {
      depends_on_task_id: dependsOnTaskId,
    });
  }

  async listDependencies(taskId: number): Promise<{ dependencies: DependencyRow[] }> {
    return this.request<{ dependencies: DependencyRow[] }>(
      "list dependencies",
      "GET",
      `/tasks/${taskId}/dependencies`,
    );
  }

  async getWorkspace(): Promise<WorkspaceRow> {
    return this.request<WorkspaceRow>("get workspace", "GET", "/workspace");
  }

  async listPlans(query: { status?: string; limit?: number } = {}): Promise<{ plans: PlanRow[] }> {
    const params = new URLSearchParams();
    if (query.status !== undefined) params.set("status", query.status);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request<{ plans: PlanRow[] }>("list plans", "GET", `/plans${qs === "" ? "" : `?${qs}`}`);
  }

  async getPlan(id: number): Promise<PlanRow> {
    return this.request<PlanRow>("get plan", "GET", `/plans/${id}`);
  }

  async listInbox(query: { status?: string; limit?: number } = {}): Promise<{ inbox: InboxRow[] }> {
    const params = new URLSearchParams();
    if (query.status !== undefined) params.set("status", query.status);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request<{ inbox: InboxRow[] }>("list inbox", "GET", `/inbox${qs === "" ? "" : `?${qs}`}`);
  }

  async getInbox(id: number): Promise<InboxRow> {
    return this.request<InboxRow>("get inbox", "GET", `/inbox/${id}`);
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
