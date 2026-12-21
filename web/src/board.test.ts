import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildBoard,
  createBoardStore,
  type BoardStore,
  fetchBoardData,
  RECENT_EVENT_LIMIT,
  type BoardClientLike,
  type BoardData,
  type DependencyRow,
  type EventRow,
  type PlanRow,
  type TaskRow,
} from "./board";
import {
  createSessionManager,
  type SessionManager,
  type SupabaseLike,
  type WorkspaceRef,
} from "./session";
import { overviewView, type OverviewModel } from "./views";
import { initialRealtimeSnapshot, type RealtimeSnapshot } from "./realtime";

function liveRealtime(): RealtimeSnapshot {
  return {
    ...initialRealtimeSnapshot(),
    signedIn: true,
    userId: "user-1",
    workspaceId: WS_A,
    channelState: "live",
    status: "live",
    canSubmit: true,
    lastSuccessfulRefreshAt: Date.parse(T3),
    lastSnapshotAppliedAt: Date.parse(T3),
  };
}

const T1 = "2026-12-20T10:00:00.000Z";
const T2 = "2026-12-20T11:00:00.000Z";
const T3 = "2026-12-20T12:00:00.000Z";

function planRow(overrides: Partial<PlanRow> = {}): PlanRow {
  return {
    id: 1,
    title: "Plan one",
    status: "active",
    createdAt: T1,
    updatedAt: T1,
    ...overrides,
  };
}

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 10,
    planId: 1,
    title: "Task ten",
    state: "pending",
    assigneeAgentId: null,
    blockedReason: null,
    blockedNextAction: null,
    evidenceLink: null,
    evidenceRefId: null,
    evidenceDigest: null,
    createdAt: T1,
    updatedAt: T1,
    ...overrides,
  };
}

function depRow(overrides: Partial<DependencyRow> = {}): DependencyRow {
  return { id: 1, taskId: 10, dependsOnTaskId: 11, ...overrides };
}

function eventRow(overrides: Partial<EventRow> = {}): EventRow {
  return {
    id: 1,
    eventId: "evt-1",
    kind: "task.created",
    payload: {},
    createdAt: T1,
    ...overrides,
  };
}

function emptyData(overrides: Partial<BoardData> = {}): BoardData {
  return { plans: [], tasks: [], dependencies: [], events: [], ...overrides };
}

describe("buildBoard mapping", () => {
  it("groups tasks under their plan and counts states from fetched rows only", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1 }), planRow({ id: 2, title: "Plan two", createdAt: T2 })],
        tasks: [
          taskRow({ id: 10, planId: 1, state: "done" }),
          taskRow({ id: 11, planId: 1, state: "in_progress" }),
          taskRow({ id: 12, planId: 2, state: "done" }),
        ],
      }),
    );
    expect(board.plans.map((group) => group.plan.id)).toEqual([1, 2]);
    expect(board.plans[0]!.tasks.map((task) => task.task.id)).toEqual([10, 11]);
    expect(board.plans[0]!.countsByState).toEqual({ done: 1, in_progress: 1 });
    expect(board.plans[1]!.countsByState).toEqual({ done: 1 });
    expect(board.countsByState).toEqual({ done: 2, in_progress: 1 });
    expect(board.totalTasks).toBe(3);
    expect(board.noPlanTasks).toEqual([]);
  });

  it("keeps plan-less and dangling-plan tasks in the no-plan bucket, never dropped or forced", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1 })],
        tasks: [
          taskRow({ id: 10, planId: 1 }),
          taskRow({ id: 11, planId: null, title: "No plan task" }),
          taskRow({ id: 12, planId: 999, title: "Missing plan task" }),
        ],
      }),
    );
    expect(board.plans[0]!.tasks.map((task) => task.task.id)).toEqual([10]);
    expect(board.noPlanTasks.map((task) => task.task.id)).toEqual([11, 12]);
    expect(board.totalTasks).toBe(3);
    expect(board.countsByState).toEqual({ pending: 3 });
  });

  it("keeps an archived plan visible with its verbatim status", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1, status: "archived" })],
        tasks: [taskRow({ id: 10 })],
      }),
    );
    expect(board.plans).toHaveLength(1);
    expect(board.plans[0]!.plan.status).toBe("archived");
    expect(board.plans[0]!.tasks).toHaveLength(1);
  });

  it("resolves dependencies in both directions to task titles", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1 })],
        tasks: [
          taskRow({ id: 10, title: "First" }),
          taskRow({ id: 11, title: "Second" }),
          taskRow({ id: 12, title: "Third" }),
        ],
        dependencies: [
          depRow({ id: 1, taskId: 11, dependsOnTaskId: 10 }),
          depRow({ id: 2, taskId: 12, dependsOnTaskId: 11 }),
        ],
      }),
    );
    const byId = new Map(
      board.plans[0]!.tasks.map((task) => [task.task.id, task]),
    );
    expect(byId.get(11)!.dependsOn).toEqual([{ taskId: 10, title: "First", dangling: false }]);
    expect(byId.get(11)!.blockedBy).toEqual([{ taskId: 12, title: "Third", dangling: false }]);
    expect(byId.get(10)!.dependsOn).toEqual([]);
    expect(byId.get(10)!.blockedBy).toEqual([{ taskId: 11, title: "Second", dangling: false }]);
    expect(byId.get(12)!.dependsOn).toEqual([{ taskId: 11, title: "Second", dangling: false }]);
  });

  it("marks a dependency on a missing task as dangling instead of crashing", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1 })],
        tasks: [taskRow({ id: 10 })],
        dependencies: [depRow({ id: 1, taskId: 10, dependsOnTaskId: 777 })],
      }),
    );
    expect(board.plans[0]!.tasks[0]!.dependsOn).toEqual([
      { taskId: 777, title: null, dangling: true },
    ]);
  });

  it("carries blocked reason/next-action and evidence references from the schema fields", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1 })],
        tasks: [
          taskRow({
            id: 10,
            state: "blocked",
            blockedReason: "Waiting on upstream",
            blockedNextAction: "Ping owner",
            evidenceLink: "artifacts/example/evidence.md ref",
            evidenceRefId: "ref-42",
            evidenceDigest: "abc123",
          }),
        ],
      }),
    );
    const task = board.plans[0]!.tasks[0]!.task;
    expect(task.state).toBe("blocked");
    expect(task.blockedReason).toBe("Waiting on upstream");
    expect(task.blockedNextAction).toBe("Ping owner");
    expect(board.plans[0]!.tasks[0]!.evidenceRefs).toEqual([
      { label: "Evidence link", value: "artifacts/example/evidence.md ref" },
      { label: "Evidence ref", value: "ref-42" },
      { label: "Evidence digest", value: "abc123" },
    ]);
  });

  it("is ordering-stable: shuffled input yields the same plan/task/event order", () => {
    const data = emptyData({
      plans: [
        planRow({ id: 2, title: "Later", createdAt: T2 }),
        planRow({ id: 1, title: "Earlier", createdAt: T1 }),
      ],
      tasks: [
        taskRow({ id: 11, createdAt: T2 }),
        taskRow({ id: 10, createdAt: T1 }),
        taskRow({ id: 12, createdAt: T1 }),
      ],
      events: [
        eventRow({ id: 1, eventId: "old", createdAt: T1 }),
        eventRow({ id: 3, eventId: "new", createdAt: T3 }),
        eventRow({ id: 2, eventId: "mid", createdAt: T2 }),
      ],
    });
    const forward = buildBoard(data);
    const reversed = buildBoard(
      emptyData({
        plans: [...data.plans].reverse(),
        tasks: [...data.tasks].reverse(),
        events: [...data.events].reverse(),
      }),
    );
    expect(reversed).toEqual(forward);
    expect(forward.plans.map((group) => group.plan.id)).toEqual([1, 2]);
    // Same created_at ties break by id; later created_at sorts after.
    expect(forward.plans[0]!.tasks.map((task) => task.task.id)).toEqual([10, 12, 11]);
    expect(forward.events.map((event) => event.eventId)).toEqual(["new", "mid", "old"]);
  });
});

type BoardResult = { data: unknown; error: { message: string } | null };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  return Promise.withResolvers<T>();
}

interface RecordedQuery {
  table: string;
  columns: string;
  workspaceId: string;
  orders: (readonly [string, boolean])[];
  limit: number | null;
}

/**
 * Read-only fake: the query builder exposes only select/eq/order/limit, so
 * any mutation call in the module under test would throw instead of
 * silently succeeding. Rows are keyed `${workspaceId}:${table}`.
 */
class FakeBoardClient implements BoardClientLike {
  rowsByKey = new Map<string, unknown[]>();
  errorByTable = new Map<string, string>();
  deferredByKey = new Map<string, Deferred<BoardResult>>();
  queries: RecordedQuery[] = [];

  resolveDeferred(key: string): void {
    const pending = this.deferredByKey.get(key);
    if (pending === undefined) {
      throw new Error(`no deferred fetch for ${key}`);
    }
    pending.resolve({ data: this.rowsByKey.get(key) ?? [], error: null });
  }

  from(table: string) {
    const record: RecordedQuery = { table, columns: "", workspaceId: "", orders: [], limit: null };
    let promise: Promise<BoardResult> | null = null;
    const builder = {
      select: (columns: string) => {
        record.columns = columns;
        return builder;
      },
      eq: (_column: string, value: string) => {
        record.workspaceId = value;
        return builder;
      },
      order: (column: string, options?: { ascending?: boolean }) => {
        record.orders.push([column, options?.ascending ?? true]);
        return builder;
      },
      limit: (count: number) => {
        record.limit = count;
        return builder;
      },
      then: <TResult1 = BoardResult, TResult2 = never>(
        onFulfilled?: ((value: BoardResult) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): Promise<TResult1 | TResult2> => {
        if (promise === null) {
          this.queries.push({ ...record, orders: [...record.orders] });
          const key = `${record.workspaceId}:${table}`;
          const pending = this.deferredByKey.get(key);
          const tableError = this.errorByTable.get(table);
          promise =
            pending !== undefined
              ? pending.promise
              : Promise.resolve(
                  tableError !== undefined
                    ? { data: null, error: { message: tableError } }
                    : { data: this.rowsByKey.get(key) ?? [], error: null },
                );
        }
        return promise.then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
}

const WS_A = "ws-alpha";
const WS_B = "ws-beta";

function seedRows(client: FakeBoardClient, workspaceId: string, title: string): void {
  client.rowsByKey.set(`${workspaceId}:plans`, [
    { id: 1, title, status: "active", created_at: T1, updated_at: T1 },
  ]);
  client.rowsByKey.set(`${workspaceId}:tasks`, [
    {
      id: 10, plan_id: 1, title: `${title} task`, state: "pending",
      assignee_agent_id: null, blocked_reason: null, blocked_next_action: null,
      evidence_link: null, evidence_ref_id: null, evidence_digest: null,
      created_at: T1, updated_at: T1,
    },
  ]);
  client.rowsByKey.set(`${workspaceId}:task_dependencies`, []);
  client.rowsByKey.set(`${workspaceId}:events`, []);
}

describe("fetchBoardData", () => {
  it("scopes every query by workspace, orders deterministically, and bounds events", async () => {
    const client = new FakeBoardClient();
    seedRows(client, WS_A, "Alpha plan");
    const { data, error } = await fetchBoardData(client, WS_A);
    expect(error).toBeNull();
    expect(data.plans).toEqual([
      planRow({ id: 1, title: "Alpha plan" }),
    ]);
    expect(client.queries.map((query) => query.table)).toEqual([
      "plans", "tasks", "task_dependencies", "events",
    ]);
    for (const query of client.queries) {
      expect(query.workspaceId).toBe(WS_A);
    }
    const eventsQuery = client.queries[3]!;
    expect(eventsQuery.limit).toBe(RECENT_EVENT_LIMIT);
    expect(eventsQuery.orders).toEqual([
      ["created_at", false],
      ["id", false],
    ]);
    const tasksQuery = client.queries[1]!;
    expect(tasksQuery.columns).toContain("state");
    expect(tasksQuery.columns).toContain("blocked_reason");
    expect(tasksQuery.columns).toContain("evidence_ref_id");
    expect(tasksQuery.orders).toEqual([
      ["created_at", true],
      ["id", true],
    ]);
  });

  it("surfaces a table error instead of partial data", async () => {
    const client = new FakeBoardClient();
    seedRows(client, WS_A, "Alpha plan");
    client.errorByTable.set("events", "events boom");
    const { data, error } = await fetchBoardData(client, WS_A);
    expect(error).toBe("events: events boom");
    expect(data).toEqual({ plans: [], tasks: [], dependencies: [], events: [] });
  });

  it("never calls a mutation method (source grep over the board module)", () => {
    const source = readFileSync(join(process.cwd(), "src", "board.ts"), "utf8");
    // The only `.delete(` in the module is Set.delete in unsubscribe.
    const withoutListenerDelete = source.replaceAll("listeners.delete(listener)", "");
    expect(withoutListenerDelete).not.toMatch(/\.(insert|update|delete|upsert|rpc)\s*\(/);
  });
});

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

function fakeSessionClient(visible: readonly WorkspaceRef[]): SupabaseLike {
  const user = { id: "owner-1", email: "owner@example.test" };
  const session = { user, access_token: "token-1" };
  return {
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
      signInWithPassword: async ({ email, password }) =>
        email === user.email && password === "owner-pass"
          ? { data: { session, user }, error: null }
          : { data: { session: null, user: null }, error: { message: "Invalid login credentials" } },
      signUp: async () => ({
        data: { session: null, user: null },
        error: { message: "Sign-up is not available in this fake." },
      }),
      resend: async () => ({ error: { message: "Resend is not available in this fake." } }),
      signOut: async () => ({ error: null }),
      refreshSession: async () => ({ data: { session }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    },
    from: (_table: string) => ({
      select: async () => ({
        data: visible.map((workspace) => ({ id: workspace.id, display_name: workspace.displayName })),
        error: null,
      }),
    }),
  };
}

async function setupBoardStore(client: FakeBoardClient): Promise<{
  store: BoardStore;
  manager: SessionManager;
}> {
  const manager = createSessionManager(
    fakeSessionClient([{ id: WS_A, displayName: "Alpha" }, { id: WS_B, displayName: "Beta" }]),
  );
  await manager.init();
  await manager.signIn("owner@example.test", "owner-pass");
  const store = createBoardStore({ client, guard: manager });
  return { store, manager };
}

describe("board store races and states", () => {
  it("clears the previous workspace synchronously on switch", async () => {
    const client = new FakeBoardClient();
    seedRows(client, WS_A, "Alpha plan");
    seedRows(client, WS_B, "Beta plan");
    const { store } = await setupBoardStore(client);
    store.syncSelection(WS_A);
    await flush();
    expect(store.getSnapshot().view?.plans[0]?.plan.title).toBe("Alpha plan");

    client.deferredByKey.set(`${WS_B}:plans`, deferred<BoardResult>());
    client.deferredByKey.set(`${WS_B}:tasks`, deferred<BoardResult>());
    client.deferredByKey.set(`${WS_B}:task_dependencies`, deferred<BoardResult>());
    client.deferredByKey.set(`${WS_B}:events`, deferred<BoardResult>());
    store.syncSelection(WS_B);
    // Same tick: no Alpha rows may remain visible under the Beta selection.
    const syncing = store.getSnapshot();
    expect(syncing.workspaceId).toBe(WS_B);
    expect(syncing.view).toBeNull();
    expect(syncing.state).toBe("loading");
  });

  it("drops a late fetch for the previous workspace after a switch", async () => {
    const client = new FakeBoardClient();
    seedRows(client, WS_A, "Alpha plan");
    seedRows(client, WS_B, "Beta plan");
    const { store } = await setupBoardStore(client);

    for (const table of ["plans", "tasks", "task_dependencies", "events"]) {
      client.deferredByKey.set(`${WS_A}:${table}`, deferred<BoardResult>());
    }
    store.syncSelection(WS_A);
    store.syncSelection(WS_B);
    await flush();
    expect(store.getSnapshot().view?.plans[0]?.plan.title).toBe("Beta plan");

    for (const table of ["plans", "tasks", "task_dependencies", "events"]) {
      client.resolveDeferred(`${WS_A}:${table}`);
    }
    await flush();
    expect(store.getSnapshot().workspaceId).toBe(WS_B);
    expect(store.getSnapshot().view?.plans[0]?.plan.title).toBe("Beta plan");
  });

  it("drops an in-flight fetch when the session epoch moves on (sign-out)", async () => {
    const client = new FakeBoardClient();
    seedRows(client, WS_A, "Alpha plan");
    const { store, manager } = await setupBoardStore(client);

    for (const table of ["plans", "tasks", "task_dependencies", "events"]) {
      client.deferredByKey.set(`${WS_A}:${table}`, deferred<BoardResult>());
    }
    store.syncSelection(WS_A);
    await flush();
    await manager.signOut();
    store.invalidate();
    for (const table of ["plans", "tasks", "task_dependencies", "events"]) {
      client.resolveDeferred(`${WS_A}:${table}`);
    }
    await flush();
    const snapshot = store.getSnapshot();
    expect(snapshot.workspaceId).toBeNull();
    expect(snapshot.view).toBeNull();
    expect(snapshot.state).toBe("idle");
  });

  it("surfaces a fetch error distinctly from empty and recovers on retry", async () => {
    const client = new FakeBoardClient();
    seedRows(client, WS_A, "Alpha plan");
    client.errorByTable.set("tasks", "tasks boom");
    const { store } = await setupBoardStore(client);
    store.syncSelection(WS_A);
    await flush();
    expect(store.getSnapshot().state).toBe("error");
    expect(store.getSnapshot().error).toContain("tasks boom");
    expect(store.getSnapshot().view).toBeNull();

    client.errorByTable.delete("tasks");
    store.retry();
    await flush();
    expect(store.getSnapshot().state).toBe("loaded");
    expect(store.getSnapshot().view?.plans[0]?.plan.title).toBe("Alpha plan");
  });

  it("reports loaded-empty (not error) when a workspace has no rows", async () => {
    const client = new FakeBoardClient();
    const { store } = await setupBoardStore(client);
    store.syncSelection(WS_A);
    await flush();
    expect(store.getSnapshot().state).toBe("loaded");
    expect(store.getSnapshot().view?.totalTasks).toBe(0);
    expect(store.getSnapshot().view?.plans).toEqual([]);
  });

  it("ignores a re-sync of the same workspace (no refetch, no clear)", async () => {
    const client = new FakeBoardClient();
    seedRows(client, WS_A, "Alpha plan");
    const { store } = await setupBoardStore(client);
    store.syncSelection(WS_A);
    await flush();
    const queriesAfterLoad = client.queries.length;
    store.syncSelection(WS_A);
    await flush();
    expect(client.queries.length).toBe(queriesAfterLoad);
    expect(store.getSnapshot().view?.plans[0]?.plan.title).toBe("Alpha plan");
  });
});

function overviewModel(overrides: Partial<OverviewModel> = {}): OverviewModel {
  return {
    workspaces: [{ id: WS_A, displayName: "Alpha" }],
    selection: { id: WS_A, displayName: "Alpha" },
    agents: [],
    agentsState: "loaded",
    agentsError: null,
    board: null,
    boardState: "loaded",
    boardError: null,
    questions: [],
    questionSubmitById: {},
    questionsState: "loaded",
    questionsError: null,
    nowMs: Date.parse(T3),
    inboxSent: [],
    inboxCompose: { draft: "", lockedMessage: null, dedupKey: null, status: "idle", error: null, confirmed: null, conflict: null },
    inboxState: "loaded",
    inboxError: null,
    realtime: liveRealtime(),
    ...overrides,
  };
}

function overviewHandlers() {
  return {
    onSelectWorkspace: vi.fn(),
    onRetryAgents: vi.fn(),
    onRefreshBoard: vi.fn(),
    onRefreshQuestions: vi.fn(),
    onQuestionDraftChange: vi.fn(),
    onSubmitQuestion: vi.fn(),
    onInboxDraftChange: vi.fn(),
    onSubmitInbox: vi.fn(),
    onRetryInbox: vi.fn(),
    onNewInboxMessage: vi.fn(),
    onRefreshInbox: vi.fn(),
    onRefreshRealtime: vi.fn(),
  };
}

describe("board section rendering", () => {
  it("renders plans, verbatim states, assignee, blocked detail, deps, evidence text, counts, and activity", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1, title: "Ship it" })],
        tasks: [
          taskRow({ id: 10, title: "First task", state: "done", assigneeAgentId: "main", evidenceRefId: "ref-9" }),
          taskRow({
            id: 11, title: "Second task", state: "blocked", assigneeAgentId: null,
            blockedReason: "Waiting on upstream", blockedNextAction: "Ping owner",
          }),
        ],
        dependencies: [depRow({ id: 1, taskId: 11, dependsOnTaskId: 10 })],
        events: [
          eventRow({ id: 2, eventId: "evt-2", kind: "task.transitioned", payload: { task_id: 11 }, createdAt: T3 }),
          eventRow({ id: 1, eventId: "evt-1", kind: "task.created", createdAt: T1 }),
        ],
      }),
    );
    const view = overviewView(overviewModel({ board }), overviewHandlers());
    document.body.append(view);
    const text = view.textContent ?? "";

    expect(view.querySelector('.plan-group[data-plan-id="1"]')).not.toBeNull();
    expect(text).toContain("Ship it");
    const counts = [...view.querySelectorAll(".state-count")].map((chip) =>
      chip.getAttribute("data-state"),
    );
    expect(counts).toEqual(["done", "blocked"]);
    expect(view.querySelector('.state-count[data-state="done"]')?.textContent).toContain("1");

    const firstRow = view.querySelector<HTMLElement>('.task-row[data-task-id="10"]')!;
    expect(firstRow.dataset.state).toBe("done");
    expect(firstRow.textContent).toContain("Assigned to main");
    expect(firstRow.textContent).toContain("Evidence ref:");
    expect(firstRow.textContent).toContain("ref-9");

    const secondRow = view.querySelector<HTMLElement>('.task-row[data-task-id="11"]')!;
    expect(secondRow.textContent).toContain("Unassigned");
    expect(secondRow.textContent).toContain("Blocked");
    expect(secondRow.textContent).toContain("Waiting on upstream");
    expect(secondRow.textContent).toContain("Ping owner");
    expect(secondRow.textContent).toContain("Depends on:");
    expect(secondRow.textContent).toContain("First task");
    expect(firstRow.textContent).toContain("Blocked by:");
    expect(firstRow.textContent).toContain("Second task");

    const events = [...view.querySelectorAll<HTMLElement>(".event-row")].map((row) => row.dataset.kind);
    expect(events).toEqual(["task.transitioned", "task.created"]);
    expect(text).toContain("evt-2");
    document.body.replaceChildren();
  });

  it("renders evidence references as plain text with no anchors", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1 })],
        tasks: [
          taskRow({
            id: 10, state: "done",
            evidenceLink: "https://example.invalid/evidence",
            evidenceRefId: "ref-1",
            evidenceDigest: "deadbeef",
          }),
        ],
      }),
    );
    const view = overviewView(overviewModel({ board }), overviewHandlers());
    const row = view.querySelector<HTMLElement>('.task-row[data-task-id="10"]')!;
    expect(row.querySelector("a")).toBeNull();
    expect(row.textContent).toContain("https://example.invalid/evidence");
    expect(row.textContent).toContain("ref-1");
    expect(row.textContent).toContain("deadbeef");
  });

  it("shows the dangling dependency marker in the row text", () => {
    const board = buildBoard(
      emptyData({
        plans: [planRow({ id: 1 })],
        tasks: [taskRow({ id: 10, title: "Lonely" })],
        dependencies: [depRow({ id: 1, taskId: 10, dependsOnTaskId: 777 })],
      }),
    );
    const view = overviewView(overviewModel({ board }), overviewHandlers());
    const row = view.querySelector<HTMLElement>('.task-row[data-task-id="10"]')!;
    expect(row.textContent).toContain("Depends on:");
    expect(row.textContent).toContain("missing task #777");
  });

  it("renders the no-plan bucket, archived badge, and plan-with-zero-tasks copy", () => {
    const board = buildBoard(
      emptyData({
        plans: [
          planRow({ id: 1, title: "Old plan", status: "archived" }),
          planRow({ id: 2, title: "Empty plan", createdAt: T2 }),
        ],
        tasks: [taskRow({ id: 10, planId: null, title: "Orphan task" })],
      }),
    );
    const view = overviewView(overviewModel({ board }), overviewHandlers());
    const text = view.textContent ?? "";
    expect(text).toContain("No plan");
    expect(text).toContain("Orphan task");
    const archived = view.querySelector('[data-plan-status="archived"]');
    expect(archived?.textContent).toContain("archived");
    expect(text).toContain("No tasks in this plan yet.");
    // The orphan is not inside any plan group.
    const orphanRow = view.querySelector<HTMLElement>('.task-row[data-task-id="10"]')!;
    expect(orphanRow.closest(".plan-group")?.classList.contains("no-plan-group")).toBe(true);
  });

  it("shows no-plans-yet empty state distinctly from loading and error", () => {
    const empty = buildBoard(emptyData());
    const emptyView = overviewView(overviewModel({ board: empty }), overviewHandlers());
    expect(emptyView.textContent).toContain("No plans yet");
    expect(emptyView.querySelector(".board-loading")).toBeNull();

    const loadingView = overviewView(
      overviewModel({ board: null, boardState: "loading" }),
      overviewHandlers(),
    );
    expect(loadingView.querySelector(".board-loading")?.textContent).toContain("Loading progress");
    expect(loadingView.textContent).not.toContain("No plans yet");

    const handlers = overviewHandlers();
    const errorView = overviewView(
      overviewModel({ board: null, boardState: "error", boardError: "boom" }),
      handlers,
    );
    const alert = errorView.querySelector(".board-error")!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("boom");
    const retry = errorView.querySelector<HTMLButtonElement>(".board-retry")!;
    retry.click();
    expect(handlers.onRefreshBoard).toHaveBeenCalledTimes(1);
  });
});
