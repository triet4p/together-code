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

/** One questions row as stored by the daemon proxy. */
export interface QuestionRow {
  id: number;
  workspace_id: string;
  asking_agent_id: string | null;
  session_id: string | null;
  prompt: string;
  status: string;
  answer: string | null;
  timeout_at: string | null;
  answered_at: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

/** One delivery-queue envelope from POST /messages/poll ({seq,event_id,kind,payload}). */
export interface MessageEnvelope {
  seq: number;
  event_id: string;
  kind: string;
  payload: unknown;
}

/** Response of POST /messages/poll; `timed_out` holds with empty messages. */
export interface PollMessagesResponse {
  messages: MessageEnvelope[];
  timed_out: boolean;
}

/** Response of POST /messages/ack. */
export interface AckMessageResponse {
  event_id: string;
  seq: number;
  state: string;
}

/** Body for POST /questions; only provided fields are sent. */
export interface CreateQuestionBody {
  prompt: string;
  asking_agent_id?: string;
  session_id?: string;
  timeout_ms?: number;
}

/** Body for POST /questions/{id}/wait; empty uses the stored deadline. */
export interface WaitQuestionBody {
  timeout_ms?: number;
}

/**
 * Response of POST /questions/{id}/wait: answered carries the answer
 * text (read fresh by the daemon), timed_out has no answer key, and
 * pending is the daemon-shutdown interruption shape.
 */
export interface WaitQuestionResponse {
  question_id: number;
  status: string;
  answer?: string;
  question?: QuestionRow;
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

/** Per-call transport options: an external abort signal and an
 * optional deadline override (`null` means no deadline at all). */
export interface RequestCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number | null;
}

/** The error a fetch produces when the caller's signal aborts. */
export function abortError(): Error {
  const err = new Error("request aborted by caller signal");
  err.name = "AbortError";
  return err;
}

/** Whether an error is a caller-signal abort (never a daemon failure). */
export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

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
    timeoutMs?: number | null,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    if (externalSignal?.aborted === true) {
      throw abortError();
    }
    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort();
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const effectiveTimeout = timeoutMs === undefined ? this.timeoutMs : timeoutMs;
    const timer =
      effectiveTimeout === null ? undefined : setTimeout(() => controller.abort(), effectiveTimeout);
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
      // A caller abort is not a daemon failure: surface it as-is so
      // callers can distinguish cancellation from unreachable.
      if (externalSignal?.aborted) {
        throw abortError();
      }
      throw new DaemonUnreachableError(operation, err);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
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

  async registerAgent(
    input: {
      sessionId: string;
      role: string;
      workspaceId?: string;
      agentId?: string;
    },
    opts: RequestCallOptions = {},
  ): Promise<AgentRow> {
    const body: Record<string, unknown> = {
      session_id: input.sessionId,
      role: input.role,
    };
    if (input.workspaceId !== undefined) body["workspace_id"] = input.workspaceId;
    if (input.agentId !== undefined) body["agent_id"] = input.agentId;
    return this.request<AgentRow>(
      "register agent",
      "POST",
      "/agents/register",
      body,
      opts.timeoutMs,
      opts.signal,
    );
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

  async createQuestion(
    body: CreateQuestionBody,
    opts: RequestCallOptions = {},
  ): Promise<QuestionRow> {
    return this.request<QuestionRow>("create question", "POST", "/questions", body, undefined, opts.signal);
  }

  async getQuestion(id: number): Promise<QuestionRow> {
    return this.request<QuestionRow>("get question", "GET", `/questions/${id}`);
  }

  /**
   * One held wait for a stored question. No general HTTP deadline is
   * applied by default: the wait holds until the daemon resolves it
   * (answer, stored deadline, or shutdown) or the caller's signal
   * aborts. `opts.timeoutMs` overrides: a number bounds this call,
   * `null` keeps it unbounded.
   */
  async waitQuestion(
    id: number,
    body: WaitQuestionBody = {},
    opts: RequestCallOptions = {},
  ): Promise<WaitQuestionResponse> {
    return this.request<WaitQuestionResponse>(
      "wait question",
      "POST",
      `/questions/${id}/wait`,
      body,
      opts.timeoutMs === undefined ? null : opts.timeoutMs,
      opts.signal,
    );
  }

  /**
   * One long-poll for due delivery-queue envelopes as `sessionId`.
   * The daemon holds the request (default ~25s server-side) and
   * answers empty `timed_out` for non-main sessions; `timeoutMs`
   * optionally shortens the hold (daemon caps it at its own hold).
   * No client-side deadline applies unless `timeoutMs` bounds the
   * hold — the caller's `signal` always governs cancellation.
   */
  async pollMessages(
    input: { sessionId: string; timeoutMs?: number },
    opts: RequestCallOptions = {},
  ): Promise<PollMessagesResponse> {
    const body: Record<string, unknown> = { session_id: input.sessionId };
    if (input.timeoutMs !== undefined) body["timeout_ms"] = input.timeoutMs;
    return this.request<PollMessagesResponse>(
      "poll messages",
      "POST",
      "/messages/poll",
      body,
      input.timeoutMs === undefined ? null : input.timeoutMs + 10_000,
      opts.signal,
    );
  }

  /**
   * Ack one delivered envelope by event_id. The daemon persists the
   * inbox ack before marking its queue item acked; a persistence
   * failure answers 502 with the item still retry-eligible.
   */
  async ackMessage(
    eventId: string,
    opts: RequestCallOptions = {},
  ): Promise<AckMessageResponse> {
    return this.request<AckMessageResponse>(
      "ack message",
      "POST",
      "/messages/ack",
      { event_id: eventId },
      undefined,
      opts.signal,
    );
  }

  async registerSession(
    input: {
      sessionId: string;
      role: string;
    },
    opts: RequestCallOptions = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "register session",
      "POST",
      "/sessions/register",
      {
        session_id: input.sessionId,
        role: input.role,
      },
      opts.timeoutMs,
      opts.signal,
    );
  }

  /**
   * One liveness beat for a registered session. The daemon stamps
   * the agent row online with a fresh `last_heartbeat_at` and never
   * creates an identity implicitly (unknown agent → error). Callers
   * pass the session's own `session_id` (and its `agent_id` when
   * known; the daemon defaults agent_id to session_id).
   */
  async heartbeatAgent(
    input: { sessionId: string; agentId?: string },
    opts: RequestCallOptions = {},
  ): Promise<AgentRow> {
    const body: Record<string, unknown> = { session_id: input.sessionId };
    if (input.agentId !== undefined) body["agent_id"] = input.agentId;
    return this.request<AgentRow>("heartbeat agent", "POST", "/agents/heartbeat", body, opts.timeoutMs, opts.signal);
  }

  /**
   * Record an explicit session shutdown. `status` is always sent by
   * this bridge ("offline" for clean shutdown) because the daemon
   * otherwise defaults to `attention_needed`. On success the daemon
   * also drops the session's local delivery eligibility.
   */
  async shutdownAgent(
    input: { sessionId: string; agentId?: string; status: string },
    opts: RequestCallOptions = {},
  ): Promise<AgentRow> {
    const body: Record<string, unknown> = { session_id: input.sessionId, status: input.status };
    if (input.agentId !== undefined) body["agent_id"] = input.agentId;
    return this.request<AgentRow>("shutdown agent", "POST", "/agents/shutdown", body, opts.timeoutMs, opts.signal);
  }

  /**
   * Remove only the session's local delivery eligibility daemon-side.
   * Fallback for when the agent shutdown write cannot update the
   * upstream row: this never attests a persisted agents.status.
   */
  async unregisterSession(
    input: { sessionId: string },
    opts: RequestCallOptions = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "unregister session",
      "POST",
      "/sessions/unregister",
      { session_id: input.sessionId },
      opts.timeoutMs,
      opts.signal,
    );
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
