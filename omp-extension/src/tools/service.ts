// Typed Together-code tool operations over the session-bound daemon
// client.
//
// The daemon is authoritative for validation, state transitions and
// audit: this layer forwards typed inputs, surfaces daemon rejections
// distinctly (validation / not-found / conflict / upstream), and never
// invents a transition the daemon did not accept. Mutation responses
// can be lost after the write landed (for example when the audit
// append fails after the task patch), so a 502 or dropped response to
// a mutation is reconciled by a safe GET read-back of the target —
// never by blindly re-POSTing or re-PATCHing.

import {
  DaemonHttpError,
  DaemonUnreachableError,
  type CreateTaskBody,
  type DependencyRow,
  type InboxRow,
  type PlanRow,
  type TaskListQuery,
  type TaskRow,
  type UpdateTaskBody,
  type WorkspaceRow,
} from "../daemon/client.js";
import type { TaskActivity } from "../session/compaction.js";

/** The daemon surface the tool operations need (DaemonClient satisfies it). */
export interface TcTransport {
  createTask(body: CreateTaskBody): Promise<TaskRow>;
  listTasks(query?: TaskListQuery): Promise<{ tasks: TaskRow[] }>;
  getTask(id: number): Promise<TaskRow>;
  updateTask(id: number, body: UpdateTaskBody): Promise<TaskRow>;
  addDependency(taskId: number, dependsOnTaskId: number): Promise<DependencyRow>;
  listDependencies(taskId: number): Promise<{ dependencies: DependencyRow[] }>;
  getWorkspace(): Promise<WorkspaceRow>;
  listPlans(query?: { status?: string; limit?: number }): Promise<{ plans: PlanRow[] }>;
  getPlan(id: number): Promise<PlanRow>;
  listInbox(query?: { status?: string; limit?: number }): Promise<{ inbox: InboxRow[] }>;
  getInbox(id: number): Promise<InboxRow>;
}

export type TcToolErrorKind =
  | "validation"
  | "not_found"
  | "conflict"
  | "upstream"
  | "unreachable"
  | "uncertain";

export type UncertainOutcome = "landed" | "not_landed" | "unknown";

export class TcToolError extends Error {
  readonly kind: TcToolErrorKind;
  readonly status: number | null;
  /** True when the failure was raised before any daemon HTTP call. */
  readonly preflight: boolean;
  /** Set only for kind "uncertain": what the read-back established. */
  readonly outcome: UncertainOutcome | null;

  constructor(
    kind: TcToolErrorKind,
    message: string,
    opts: { status?: number | null; preflight?: boolean; outcome?: UncertainOutcome | null } = {},
  ) {
    super(message);
    this.name = "TcToolError";
    this.kind = kind;
    this.status = opts.status ?? null;
    this.preflight = opts.preflight ?? false;
    this.outcome = opts.outcome ?? null;
  }
}

export interface CreateTaskInput {
  title: string;
  state?: string;
  planId?: number;
  assigneeAgentId?: string;
  blockedReason?: string;
  blockedNextAction?: string;
  evidenceLink?: string;
  evidenceRefId?: string;
  evidenceDigest?: string;
}

export interface UpdateTaskInput {
  taskId: number;
  title?: string;
  state?: string;
  planId?: number;
  assigneeAgentId?: string;
  blockedReason?: string;
  blockedNextAction?: string;
  evidenceLink?: string;
  evidenceRefId?: string;
  evidenceDigest?: string;
}

export interface TaskDoneInput {
  taskId: number;
  evidenceLink?: string;
  evidenceRefId?: string;
  evidenceDigest?: string;
}

export interface BlockTaskInput {
  taskId: number;
  blockedReason: string;
  blockedNextAction: string;
}

export type Reconciliation = "applied" | "landed";

export interface TaskMutationResult {
  task: TaskRow;
  reconciliation: Reconciliation;
}

export interface DependencyMutationResult {
  dependency: DependencyRow;
  reconciliation: Reconciliation;
}

const MAX_BLOCKED_FIELD_LENGTH = 1000;

export function classifyTcToolError(err: unknown, operation: string): TcToolError {
  if (err instanceof TcToolError) return err;
  if (err instanceof DaemonHttpError) {
    const kind: TcToolErrorKind =
      err.status === 400
        ? "validation"
        : err.status === 404
          ? "not_found"
          : err.status === 409
            ? "conflict"
            : "upstream";
    return new TcToolError(kind, `${operation}: ${err.message}`, { status: err.status });
  }
  if (err instanceof DaemonUnreachableError) {
    return new TcToolError("unreachable", `${operation}: ${err.message}`);
  }
  return new TcToolError(
    "upstream",
    `${operation}: ${err instanceof Error ? err.message : String(err)}`,
  );
}

function isUncertainTrigger(err: unknown): boolean {
  // A 502 or a dropped connection after a mutation request was sent:
  // the write may have landed before the response was lost.
  return (
    (err instanceof DaemonHttpError && err.status === 502) ||
    err instanceof DaemonUnreachableError
  );
}

function requirePositiveId(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new TcToolError("validation", `${name} must be a positive integer`, { preflight: true });
  }
  return value;
}

function requireNonEmptyText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TcToolError("validation", `${name} is required and must not be empty`, {
      preflight: true,
    });
  }
  return value.trim();
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function nullableEquals(actual: string | null, intended: string): boolean {
  // Null and "" are the same empty value here: the daemon clears
  // blocked fields to NULL when a task leaves `blocked`, while a
  // clearing patch carries "".
  return intended.trim() === "" ? actual === null || actual === "" : actual === intended.trim();
}

/** Whether a read-back row carries every field the patch intended to set. */
function patchLanded(row: TaskRow, body: UpdateTaskBody): boolean {
  if (body.state !== undefined && row.state !== body.state) return false;
  if (body.title !== undefined && row.title !== body.title.trim()) return false;
  if (body.plan_id !== undefined && row.plan_id !== body.plan_id) return false;
  if (body.assignee_agent_id !== undefined && !nullableEquals(row.assignee_agent_id, body.assignee_agent_id)) return false;
  if (body.evidence_link !== undefined && !nullableEquals(row.evidence_link, body.evidence_link)) return false;
  if (body.evidence_ref_id !== undefined && !nullableEquals(row.evidence_ref_id, body.evidence_ref_id)) return false;
  if (body.evidence_digest !== undefined && !nullableEquals(row.evidence_digest, body.evidence_digest)) return false;
  if (body.blocked_reason !== undefined && !nullableEquals(row.blocked_reason, body.blocked_reason)) return false;
  if (body.blocked_next_action !== undefined && !nullableEquals(row.blocked_next_action, body.blocked_next_action)) return false;
  return true;
}

function createMatches(row: TaskRow, body: CreateTaskBody): boolean {
  const intendedState = (body.state ?? "pending").trim() || "pending";
  if (row.state !== intendedState) return false;
  if (row.title !== body.title.trim()) return false;
  if (body.plan_id !== undefined && row.plan_id !== body.plan_id) return false;
  if (body.assignee_agent_id !== undefined && row.assignee_agent_id !== body.assignee_agent_id) return false;
  if (body.evidence_link !== undefined && row.evidence_link !== body.evidence_link) return false;
  if (body.evidence_ref_id !== undefined && row.evidence_ref_id !== body.evidence_ref_id) return false;
  if (body.evidence_digest !== undefined && row.evidence_digest !== body.evidence_digest) return false;
  if (body.blocked_reason !== undefined && !nullableEquals(row.blocked_reason, body.blocked_reason)) return false;
  if (body.blocked_next_action !== undefined && !nullableEquals(row.blocked_next_action, body.blocked_next_action)) return false;
  return true;
}

/** Optional TcTools dependencies. */
export interface TcToolsDeps {
  /**
   * Notified after a task load/mutation succeeds (including a reconciled
   * `landed` outcome), so the owning session can retain the touched task
   * as its active coordination context. Never called on failure.
   */
  onTaskActivity?: (activity: TaskActivity) => void;
}

export class TcTools {
  private readonly getTransport: () => Promise<TcTransport>;
  private readonly deps: TcToolsDeps;

  constructor(getTransport: () => Promise<TcTransport>, deps: TcToolsDeps = {}) {
    this.getTransport = getTransport;
    this.deps = deps;
  }

  private noteTaskRow(row: TaskRow): void {
    this.deps.onTaskActivity?.({
      taskId: row.id,
      workspaceId: row.workspace_id,
      planId: row.plan_id,
    });
  }

  private async transport(operation: string): Promise<TcTransport> {
    try {
      return await this.getTransport();
    } catch (err) {
      throw classifyTcToolError(err, operation);
    }
  }

  private async read<T>(operation: string, run: (t: TcTransport) => Promise<T>): Promise<T> {
    const transport = await this.transport(operation);
    try {
      return await run(transport);
    } catch (err) {
      throw classifyTcToolError(err, operation);
    }
  }

  async createTask(input: CreateTaskInput): Promise<TaskMutationResult> {
    const title = requireNonEmptyText(input?.title, "title");
    const body: CreateTaskBody = { title };
    if (input.state !== undefined) body.state = input.state;
    if (input.planId !== undefined) body.plan_id = input.planId;
    if (input.assigneeAgentId !== undefined) body.assignee_agent_id = input.assigneeAgentId;
    if (input.blockedReason !== undefined) body.blocked_reason = input.blockedReason;
    if (input.blockedNextAction !== undefined) body.blocked_next_action = input.blockedNextAction;
    if (input.evidenceLink !== undefined) body.evidence_link = input.evidenceLink;
    if (input.evidenceRefId !== undefined) body.evidence_ref_id = input.evidenceRefId;
    if (input.evidenceDigest !== undefined) body.evidence_digest = input.evidenceDigest;

    const transport = await this.transport("create task");
    try {
      const task = await transport.createTask(body);
      this.noteTaskRow(task);
      return { task, reconciliation: "applied" };
    } catch (err) {
      if (!isUncertainTrigger(err)) throw classifyTcToolError(err, "create task");
      const landed = await this.reconcileCreate(transport, body, err);
      this.noteTaskRow(landed.task);
      return landed;
    }
  }

  private async reconcileCreate(
    transport: TcTransport,
    body: CreateTaskBody,
    cause: unknown,
  ): Promise<TaskMutationResult> {
    const operation = "create task";
    let rows: TaskRow[];
    try {
      const listed = await transport.listTasks({
        state: (body.state ?? "pending").trim() || "pending",
        limit: 500,
      });
      rows = listed.tasks;
    } catch {
      throw new TcToolError(
        "uncertain",
        `${operation}: mutation response was lost and read-back failed; outcome unknown (not retried)`,
        { outcome: "unknown" },
      );
    }
    void cause;
    const matches = rows.filter((row) => createMatches(row, body));
    if (matches.length === 1) {
      return { task: matches[0] as TaskRow, reconciliation: "landed" };
    }
    if (matches.length === 0) {
      throw new TcToolError(
        "uncertain",
        `${operation}: mutation response was lost; read-back shows the task was not created (not retried)`,
        { outcome: "not_landed" },
      );
    }
    throw new TcToolError(
      "uncertain",
      `${operation}: mutation response was lost and read-back is ambiguous (${matches.length} matching rows); outcome unknown (not retried)`,
      { outcome: "unknown" },
    );
  }

  async listTasks(query: TaskListQuery = {}): Promise<{ tasks: TaskRow[] }> {
    return this.read("list tasks", (t) => t.listTasks(query));
  }

  async getTask(taskId: number): Promise<TaskRow> {
    const id = requirePositiveId(taskId, "task_id");
    const row = await this.read("get task", (t) => t.getTask(id));
    this.noteTaskRow(row);
    return row;
  }

  async updateTask(input: UpdateTaskInput): Promise<TaskMutationResult> {
    const id = requirePositiveId(input?.taskId, "task_id");
    const body: UpdateTaskBody = {};
    if (input.title !== undefined) body.title = input.title;
    if (input.state !== undefined) body.state = input.state;
    if (input.planId !== undefined) body.plan_id = input.planId;
    if (input.assigneeAgentId !== undefined) body.assignee_agent_id = input.assigneeAgentId;
    if (input.blockedReason !== undefined) body.blocked_reason = input.blockedReason;
    if (input.blockedNextAction !== undefined) body.blocked_next_action = input.blockedNextAction;
    if (input.evidenceLink !== undefined) body.evidence_link = input.evidenceLink;
    if (input.evidenceRefId !== undefined) body.evidence_ref_id = input.evidenceRefId;
    if (input.evidenceDigest !== undefined) body.evidence_digest = input.evidenceDigest;
    if (Object.keys(body).length === 0) {
      throw new TcToolError("validation", "update task: no fields to update", { preflight: true });
    }
    return this.patchTask(id, body, "update task");
  }

  /**
   * Close an eligible (in_review) task with exactly one guarded PATCH
   * carrying state=done plus evidence references only. The daemon
   * validates the transition; an illegal hop surfaces as its conflict
   * rejection and is never auto-stepped through intermediate states.
   */
  async taskDone(input: TaskDoneInput): Promise<TaskMutationResult> {
    const id = requirePositiveId(input?.taskId, "task_id");
    const body: UpdateTaskBody = { state: "done" };
    const link = trimmedOrUndefined(input.evidenceLink);
    if (link !== undefined) body.evidence_link = link;
    const refId = trimmedOrUndefined(input.evidenceRefId);
    if (refId !== undefined) body.evidence_ref_id = refId;
    const digest = trimmedOrUndefined(input.evidenceDigest);
    if (digest !== undefined) body.evidence_digest = digest;
    return this.patchTask(id, body, "task done");
  }

  /**
   * Block a task in one PATCH carrying state, reason and next action
   * together. Missing/empty reason or next action fails pre-flight
   * with zero daemon calls — no partial block state is ever sent.
   */
  async blockTask(input: BlockTaskInput): Promise<TaskMutationResult> {
    const id = requirePositiveId(input?.taskId, "task_id");
    const reason = requireNonEmptyText(input?.blockedReason, "blocked_reason");
    const nextAction = requireNonEmptyText(input?.blockedNextAction, "blocked_next_action");
    if (reason.length > MAX_BLOCKED_FIELD_LENGTH) {
      throw new TcToolError("validation", "blocked_reason exceeds the daemon length bound", {
        preflight: true,
      });
    }
    if (nextAction.length > MAX_BLOCKED_FIELD_LENGTH) {
      throw new TcToolError("validation", "blocked_next_action exceeds the daemon length bound", {
        preflight: true,
      });
    }
    const body: UpdateTaskBody = {
      state: "blocked",
      blocked_reason: reason,
      blocked_next_action: nextAction,
    };
    return this.patchTask(id, body, "block task");
  }

  private async patchTask(
    id: number,
    body: UpdateTaskBody,
    operation: string,
  ): Promise<TaskMutationResult> {
    const transport = await this.transport(operation);
    try {
      const task = await transport.updateTask(id, body);
      this.noteTaskRow(task);
      return { task, reconciliation: "applied" };
    } catch (err) {
      if (!isUncertainTrigger(err)) throw classifyTcToolError(err, operation);
    }
    // Uncertain write: reconcile by safe read-back, never re-PATCH.
    let row: TaskRow;
    try {
      row = await transport.getTask(id);
    } catch {
      throw new TcToolError(
        "uncertain",
        `${operation}: mutation response was lost and read-back failed; outcome unknown (not retried)`,
        { outcome: "unknown" },
      );
    }
    if (patchLanded(row, body)) {
      this.noteTaskRow(row);
      return { task: row, reconciliation: "landed" };
    }
    throw new TcToolError(
      "uncertain",
      `${operation}: mutation response was lost; read-back shows the patch did not land (state=${row.state}, not retried)`,
      { outcome: "not_landed" },
    );
  }

  async addDependency(input: {
    taskId: number;
    dependsOnTaskId: number;
  }): Promise<DependencyMutationResult> {
    const taskId = requirePositiveId(input?.taskId, "task_id");
    const dependsOnTaskId = requirePositiveId(input?.dependsOnTaskId, "depends_on_task_id");
    const transport = await this.transport("add dependency");
    try {
      const dependency = await transport.addDependency(taskId, dependsOnTaskId);
      this.deps.onTaskActivity?.({ taskId });
      return { dependency, reconciliation: "applied" };
    } catch (err) {
      if (!isUncertainTrigger(err)) throw classifyTcToolError(err, "add dependency");
    }
    let edges: DependencyRow[];
    try {
      edges = (await transport.listDependencies(taskId)).dependencies;
    } catch {
      throw new TcToolError(
        "uncertain",
        "add dependency: mutation response was lost and read-back failed; outcome unknown (not retried)",
        { outcome: "unknown" },
      );
    }
    const found = edges.find((edge) => edge.depends_on_task_id === dependsOnTaskId);
    if (found !== undefined) {
      this.deps.onTaskActivity?.({ taskId });
      return { dependency: found, reconciliation: "landed" };
    }
    throw new TcToolError(
      "uncertain",
      "add dependency: mutation response was lost; read-back shows the edge did not land (not retried)",
      { outcome: "not_landed" },
    );
  }

  async listDependencies(taskId: number): Promise<{ dependencies: DependencyRow[] }> {
    const id = requirePositiveId(taskId, "task_id");
    return this.read("list dependencies", (t) => t.listDependencies(id));
  }

  async getWorkspace(): Promise<WorkspaceRow> {
    return this.read("get workspace", (t) => t.getWorkspace());
  }

  async listPlans(query: { status?: string; limit?: number } = {}): Promise<{ plans: PlanRow[] }> {
    return this.read("list plans", (t) => t.listPlans(query));
  }

  async getPlan(planId: number): Promise<PlanRow> {
    const id = requirePositiveId(planId, "plan_id");
    return this.read("get plan", (t) => t.getPlan(id));
  }

  /** Read-only: inbox rows are never forwarded or acked by these tools. */
  async listInbox(query: { status?: string; limit?: number } = {}): Promise<{ inbox: InboxRow[] }> {
    return this.read("list inbox", (t) => t.listInbox(query));
  }

  /** Read-only: inbox rows are never forwarded or acked by these tools. */
  async getInbox(inboxId: number): Promise<InboxRow> {
    const id = requirePositiveId(inboxId, "inbox_id");
    return this.read("get inbox", (t) => t.getInbox(id));
  }
}
