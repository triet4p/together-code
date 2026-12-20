import type { GuardedResult } from "./session";
import type { EpochGuardLike } from "./workspaces";

// Read-only progress board for one selected workspace: plans, tasks,
// task dependencies, and recent events.
//
// Schema mapping (supabase/migrations/0001_core_schema.sql) — this module
// renders only columns that exist:
// - plans: id, title, status ('active' | 'archived'), created_at, updated_at
// - tasks: id, plan_id (nullable), title, state ('pending' | 'ready' |
//   'in_progress' | 'in_review' | 'done' | 'blocked'), assignee_agent_id
//   (nullable), blocked_reason, blocked_next_action, evidence_link,
//   evidence_ref_id, evidence_digest, created_at, updated_at. The task
//   status column is named `state`; it is shown verbatim.
// - task_dependencies: task_id depends on depends_on_task_id.
// - events: event_id, kind, payload (jsonb object), created_at. There are
//   no actor/subject columns; actor-like detail, when a writer records it,
//   lives inside payload and is rendered as that payload's text.
//
// Evidence columns render as plain text references only — never fetched,
// never linked to content. This module only selects; it never writes.

export const TASK_STATES = [
  "pending",
  "ready",
  "in_progress",
  "in_review",
  "done",
  "blocked",
] as const;

export const RECENT_EVENT_LIMIT = 50;

const PLAN_COLUMNS = "id,title,status,created_at,updated_at";
const TASK_COLUMNS =
  "id,plan_id,title,state,assignee_agent_id,blocked_reason,blocked_next_action," +
  "evidence_link,evidence_ref_id,evidence_digest,created_at,updated_at";
const DEPENDENCY_COLUMNS = "id,task_id,depends_on_task_id";
const EVENT_COLUMNS = "id,event_id,kind,payload,created_at";

export interface PlanRow {
  id: number;
  title: string;
  status: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface TaskRow {
  id: number;
  planId: number | null;
  title: string;
  state: string;
  assigneeAgentId: string | null;
  blockedReason: string | null;
  blockedNextAction: string | null;
  evidenceLink: string | null;
  evidenceRefId: string | null;
  evidenceDigest: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface DependencyRow {
  id: number;
  taskId: number;
  dependsOnTaskId: number;
}

export interface EventRow {
  id: number;
  eventId: string;
  kind: string;
  payload: Readonly<Record<string, unknown>>;
  createdAt: string | null;
}

export interface BoardData {
  plans: readonly PlanRow[];
  tasks: readonly TaskRow[];
  dependencies: readonly DependencyRow[];
  events: readonly EventRow[];
}

/** One resolved direction of a dependency edge. */
export interface DependencyRef {
  taskId: number;
  /** Task title, or null when the referenced task is not in the fetched set. */
  title: string | null;
  dangling: boolean;
}

export interface EvidenceRefView {
  label: string;
  value: string;
}

export interface BoardTaskView {
  task: TaskRow;
  /** Tasks this task depends on (edges where task_id is this task). */
  dependsOn: readonly DependencyRef[];
  /** Tasks that depend on this task (edges where depends_on_task_id is this task). */
  blockedBy: readonly DependencyRef[];
  evidenceRefs: readonly EvidenceRefView[];
}

export interface PlanGroup {
  plan: PlanRow;
  tasks: readonly BoardTaskView[];
  countsByState: Readonly<Record<string, number>>;
}

export interface BoardView {
  plans: readonly PlanGroup[];
  /**
   * Tasks with no plan, or whose plan_id does not resolve to a fetched plan.
   * Rendered in an explicit no-plan bucket — never dropped, never forced
   * into a plan they do not name.
   */
  noPlanTasks: readonly BoardTaskView[];
  /** Counts derived from the fetched task rows only. */
  countsByState: Readonly<Record<string, number>>;
  totalTasks: number;
  events: readonly EventRow[];
}

function compareRows(
  a: { createdAt: string | null; id: number },
  b: { createdAt: string | null; id: number },
): number {
  const aTime = a.createdAt ?? "";
  const bTime = b.createdAt ?? "";
  if (aTime !== bTime) {
    return aTime < bTime ? -1 : 1;
  }
  return a.id - b.id;
}

function compareEventsDesc(a: EventRow, b: EventRow): number {
  const aTime = a.createdAt ?? "";
  const bTime = b.createdAt ?? "";
  if (aTime !== bTime) {
    return aTime > bTime ? -1 : 1;
  }
  return b.id - a.id;
}

function bump(counts: Record<string, number>, state: string): void {
  counts[state] = (counts[state] ?? 0) + 1;
}

function evidenceRefs(task: TaskRow): EvidenceRefView[] {
  const refs: EvidenceRefView[] = [];
  if (task.evidenceLink !== null) {
    refs.push({ label: "Evidence link", value: task.evidenceLink });
  }
  if (task.evidenceRefId !== null) {
    refs.push({ label: "Evidence ref", value: task.evidenceRefId });
  }
  if (task.evidenceDigest !== null) {
    refs.push({ label: "Evidence digest", value: task.evidenceDigest });
  }
  return refs;
}

/**
 * Pure mapping from fetched rows to the rendered board. Re-sorts every
 * collection deterministically (created_at, then id; events newest first),
 * so the output is stable regardless of fetch order.
 */
export function buildBoard(data: BoardData): BoardView {
  const plans = [...data.plans].sort(compareRows);
  const tasks = [...data.tasks].sort(compareRows);
  const dependencies = [...data.dependencies].sort((a, b) => a.id - b.id);
  const events = [...data.events].sort(compareEventsDesc);

  const titleByTaskId = new Map<number, string>();
  for (const task of tasks) {
    titleByTaskId.set(task.id, task.title);
  }

  function taskView(task: TaskRow): BoardTaskView {
    const ref = (taskId: number): DependencyRef => {
      const title = titleByTaskId.get(taskId);
      return title === undefined
        ? { taskId, title: null, dangling: true }
        : { taskId, title, dangling: false };
    };
    return {
      task,
      dependsOn: dependencies
        .filter((edge) => edge.taskId === task.id)
        .map((edge) => ref(edge.dependsOnTaskId)),
      blockedBy: dependencies
        .filter((edge) => edge.dependsOnTaskId === task.id)
        .map((edge) => ref(edge.taskId)),
      evidenceRefs: evidenceRefs(task),
    };
  }

  const planIds = new Set(plans.map((plan) => plan.id));
  const groups: PlanGroup[] = plans.map((plan) => ({
    plan,
    tasks: [],
    countsByState: {},
  }));
  const groupByPlanId = new Map(groups.map((group) => [group.plan.id, group]));
  const noPlanTasks: BoardTaskView[] = [];
  const countsByState: Record<string, number> = {};

  for (const task of tasks) {
    bump(countsByState, task.state);
    const view = taskView(task);
    const group =
      task.planId !== null && planIds.has(task.planId)
        ? groupByPlanId.get(task.planId)
        : undefined;
    if (group === undefined) {
      noPlanTasks.push(view);
    } else {
      (group.tasks as BoardTaskView[]).push(view);
      bump(group.countsByState as Record<string, number>, task.state);
    }
  }

  return {
    plans: groups,
    noPlanTasks,
    countsByState,
    totalTasks: tasks.length,
    events,
  };
}

/** State counts in canonical enum order, then any unexpected states A–Z. */
export function orderedStateCounts(
  counts: Readonly<Record<string, number>>,
): readonly (readonly [string, number])[] {
  const entries: (readonly [string, number])[] = [];
  for (const state of TASK_STATES) {
    const count = counts[state];
    if (count !== undefined && count > 0) {
      entries.push([state, count]);
    }
  }
  const extras = Object.keys(counts)
    .filter((state) => !(TASK_STATES as readonly string[]).includes(state) && counts[state]! > 0)
    .sort();
  for (const state of extras) {
    entries.push([state, counts[state]!]);
  }
  return entries;
}

export interface BoardQueryLike
  extends PromiseLike<{ data: unknown; error: { message: string } | null }> {
  select(columns: string): BoardQueryLike;
  eq(column: string, value: string): BoardQueryLike;
  order(column: string, options?: { ascending?: boolean }): BoardQueryLike;
  limit(count: number): BoardQueryLike;
}

export interface BoardClientLike {
  from(table: string): BoardQueryLike;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type QueryResult = { data: unknown; error: { message: string } | null };

function parsePlans(data: unknown): PlanRow[] | null {
  if (!Array.isArray(data)) {
    return null;
  }
  const plans: PlanRow[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const id = numberOrNull(record["id"]);
    if (id === null || typeof record["title"] !== "string") continue;
    plans.push({
      id,
      title: record["title"],
      status: typeof record["status"] === "string" ? record["status"] : "",
      createdAt: stringOrNull(record["created_at"]),
      updatedAt: stringOrNull(record["updated_at"]),
    });
  }
  return plans;
}

function parseTasks(data: unknown): TaskRow[] | null {
  if (!Array.isArray(data)) {
    return null;
  }
  const tasks: TaskRow[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const id = numberOrNull(record["id"]);
    if (id === null || typeof record["title"] !== "string") continue;
    tasks.push({
      id,
      planId: numberOrNull(record["plan_id"]),
      title: record["title"],
      state: typeof record["state"] === "string" ? record["state"] : "",
      assigneeAgentId: stringOrNull(record["assignee_agent_id"]),
      blockedReason: stringOrNull(record["blocked_reason"]),
      blockedNextAction: stringOrNull(record["blocked_next_action"]),
      evidenceLink: stringOrNull(record["evidence_link"]),
      evidenceRefId: stringOrNull(record["evidence_ref_id"]),
      evidenceDigest: stringOrNull(record["evidence_digest"]),
      createdAt: stringOrNull(record["created_at"]),
      updatedAt: stringOrNull(record["updated_at"]),
    });
  }
  return tasks;
}

function parseDependencies(data: unknown): DependencyRow[] | null {
  if (!Array.isArray(data)) {
    return null;
  }
  const dependencies: DependencyRow[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const id = numberOrNull(record["id"]);
    const taskId = numberOrNull(record["task_id"]);
    const dependsOnTaskId = numberOrNull(record["depends_on_task_id"]);
    if (id === null || taskId === null || dependsOnTaskId === null) continue;
    dependencies.push({ id, taskId, dependsOnTaskId });
  }
  return dependencies;
}

function parseEvents(data: unknown): EventRow[] | null {
  if (!Array.isArray(data)) {
    return null;
  }
  const events: EventRow[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const id = numberOrNull(record["id"]);
    if (id === null || typeof record["kind"] !== "string") continue;
    const payload = record["payload"];
    events.push({
      id,
      eventId: typeof record["event_id"] === "string" ? record["event_id"] : "",
      kind: record["kind"],
      payload:
        typeof payload === "object" && payload !== null && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {},
      createdAt: stringOrNull(record["created_at"]),
    });
  }
  return events;
}

/**
 * Read-only fetch of one workspace's board rows. Every query is scoped by
 * `eq workspace_id` (RLS also enforces membership). Plans, tasks, and
 * dependencies are ordered deterministically; events are the latest
 * RECENT_EVENT_LIMIT, newest first. Never writes.
 */
export async function fetchBoardData(
  client: BoardClientLike,
  workspaceId: string,
): Promise<{ data: BoardData; error: string | null }> {
  const empty: BoardData = { plans: [], tasks: [], dependencies: [], events: [] };
  const results: QueryResult[] = await Promise.all([
    client
      .from("plans")
      .select(PLAN_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true }),
    client
      .from("tasks")
      .select(TASK_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true }),
    client
      .from("task_dependencies")
      .select(DEPENDENCY_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true }),
    client
      .from("events")
      .select(EVENT_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(RECENT_EVENT_LIMIT),
  ]);

  const names = ["plans", "tasks", "task_dependencies", "events"] as const;
  const parsers = [parsePlans, parseTasks, parseDependencies, parseEvents] as const;
  const parsed: unknown[] = [];
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index]!;
    if (result.error !== null) {
      return { data: empty, error: `${names[index]}: ${result.error.message}` };
    }
    const value = parsers[index]!(result.data);
    if (value === null) {
      return { data: empty, error: `Unexpected ${names[index]} response.` };
    }
    parsed.push(value);
  }
  return {
    data: {
      plans: parsed[0] as PlanRow[],
      tasks: parsed[1] as TaskRow[],
      dependencies: parsed[2] as DependencyRow[],
      events: parsed[3] as EventRow[],
    },
    error: null,
  };
}

export type BoardLoadState = "idle" | "loading" | "loaded" | "error";

export interface BoardStoreSnapshot {
  workspaceId: string | null;
  view: BoardView | null;
  state: BoardLoadState;
  error: string | null;
  generation: number;
}

export interface BoardStore {
  subscribe(listener: (snapshot: BoardStoreSnapshot) => void): () => void;
  getSnapshot(): BoardStoreSnapshot;
  /**
   * Point the board at a workspace selection. A changed selection clears the
   * previous workspace's board synchronously (same tick, before any fetch
   * resolves); null clears to idle. Re-syncing the same id is a no-op.
   */
  syncSelection(workspaceId: string | null): void;
  /** Refetch the current selection (current rows stay until replaced); resolves when the load settles. */
  refresh(): Promise<void>;
  retry(): Promise<void>;
  /** Drop everything and clear synchronously (sign-out / session loss). */
  invalidate(): void;
}

export function createBoardStore(deps: {
  client: BoardClientLike | null;
  guard: EpochGuardLike;
}): BoardStore {
  let workspaceId: string | null = null;
  let view: BoardView | null = null;
  let state: BoardLoadState = "idle";
  let error: string | null = null;
  let generation = 0;
  const listeners = new Set<(snapshot: BoardStoreSnapshot) => void>();

  function snapshot(): BoardStoreSnapshot {
    return { workspaceId, view, state, error, generation };
  }

  function emit(): void {
    const snap = snapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  async function load(gen: number, targetWorkspaceId: string): Promise<void> {
    if (deps.client === null) {
      if (gen === generation) {
        view = null;
        state = "error";
        error = "Workspace data is not configured.";
        emit();
      }
      return;
    }
    const epoch = deps.guard.currentEpoch();
    const result: GuardedResult<{ data: BoardData; error: string | null }> =
      await deps.guard.runGuarded(epoch, () =>
        fetchBoardData(deps.client as BoardClientLike, targetWorkspaceId),
      );
    // Dropped when the session identity moved on mid-flight; the generation
    // check drops results for a workspace that is no longer selected.
    if (result.status === "dropped" || gen !== generation) {
      return;
    }
    if (result.value.error !== null) {
      view = null;
      state = "error";
      error = result.value.error;
    } else {
      view = buildBoard(result.value.data);
      state = "loaded";
      error = null;
    }
    emit();
  }

  const store: BoardStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return snapshot();
    },

    syncSelection(nextWorkspaceId) {
      if (nextWorkspaceId === workspaceId) {
        return;
      }
      generation += 1;
      workspaceId = nextWorkspaceId;
      // Clear synchronously: rows from the previous workspace must never be
      // visible under the new selection, even for one painted frame.
      view = null;
      error = null;
      state = nextWorkspaceId === null ? "idle" : "loading";
      emit();
      if (nextWorkspaceId !== null) {
        void load(generation, nextWorkspaceId);
      }
    },

    refresh() {
      if (workspaceId === null) {
        return Promise.resolve();
      }
      state = "loading";
      error = null;
      emit();
      return load(generation, workspaceId);
    },

    retry() {
      return store.refresh();
    },

    invalidate() {
      const hadState =
        workspaceId !== null || view !== null || state !== "idle";
      generation += 1;
      workspaceId = null;
      view = null;
      state = "idle";
      error = null;
      if (hadState) {
        emit();
      }
    },
  };
  return store;
}
