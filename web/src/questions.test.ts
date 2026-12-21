import { describe, expect, it, vi } from "vitest";
import {
  createQuestionsStore,
  deadlineInfo,
  fetchPendingQuestions,
  validateAnswer,
  type QuestionRow,
  type QuestionsClientLike,
  type QuestionsStore,
  type QuestionsQueryLike,
  type RpcResultLike,
} from "./questions";
import {
  createSessionManager,
  type SessionManager,
  type SupabaseLike,
  type WorkspaceRef,
} from "./session";
import { overviewView, type OverviewHandlers, type OverviewModel } from "./views";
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
    lastSuccessfulRefreshAt: NOW,
    lastSnapshotAppliedAt: NOW,
  };
}

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const FUTURE = "2999-01-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";
const WS_A = "ws-alpha";
const WS_B = "ws-beta";

function questionRow(overrides: Partial<QuestionRow> = {}): QuestionRow {
  return {
    id: 7,
    prompt: "Which option should we ship?",
    askingAgentId: "main",
    sessionId: "session-1",
    status: "pending",
    answer: null,
    timeoutAt: FUTURE,
    answeredAt: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

type FakeRow = QuestionRow & { workspaceId: string };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  return Promise.withResolvers<T>();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await Promise.resolve();
  }
}

class FakeQuestionsQuery implements QuestionsQueryLike {
  private filters: Record<string, string | number> = {};

  constructor(
    private readonly client: FakeQuestionsClient,
    private readonly table: string,
  ) {}

  select(_columns: string): this {
    return this;
  }

  eq(column: string, value: string | number): this {
    this.filters[column] = value;
    return this;
  }

  order(): this {
    return this;
  }

  then<TResult1 = RpcResultLike, TResult2 = never>(
    onfulfilled?: ((value: RpcResultLike) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.client.runQuery(this.table, this.filters)).then(
      onfulfilled,
      onrejected,
    );
  }
}

class FakeQuestionsClient implements QuestionsClientLike {
  rows: FakeRow[] = [];
  rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  rpcImpl: ((args: Record<string, unknown>) => Promise<RpcResultLike>) | null = null;
  queryError: string | null = null;

  from(table: string): QuestionsQueryLike {
    return new FakeQuestionsQuery(this, table);
  }

  runQuery(_table: string, filters: Record<string, string | number>): RpcResultLike {
    if (this.queryError !== null) {
      return { data: null, error: { message: this.queryError } };
    }
    const matched = this.rows.filter((row) => {
      if (filters["workspace_id"] !== undefined && row.workspaceId !== filters["workspace_id"]) {
        return false;
      }
      if (filters["status"] !== undefined && row.status !== filters["status"]) return false;
      if (filters["id"] !== undefined && row.id !== filters["id"]) return false;
      return true;
    });
    return {
      data: matched.map((row) => ({
        id: row.id,
        asking_agent_id: row.askingAgentId,
        session_id: row.sessionId,
        prompt: row.prompt,
        status: row.status,
        answer: row.answer,
        timeout_at: row.timeoutAt,
        answered_at: row.answeredAt,
        created_at: row.createdAt,
      })),
      error: null,
    };
  }

  async rpc(fn: string, args: Record<string, unknown>): Promise<RpcResultLike> {
    this.rpcCalls.push({ fn, args });
    if (this.rpcImpl !== null) {
      return this.rpcImpl(args);
    }
    return this.applyAnswer(args);
  }

  applyAnswer(args: Record<string, unknown>): RpcResultLike {
    const row = this.rows.find(
      (candidate) =>
        candidate.workspaceId === args["p_workspace_id"] &&
        candidate.id === args["p_question_id"] &&
        candidate.status === "pending",
    );
    if (row === undefined) {
      return { data: null, error: { message: "operation not permitted for this workspace" } };
    }
    row.status = "answered";
    row.answer = String(args["p_answer"]).trim();
    row.answeredAt = "2026-12-20T12:00:00.000Z";
    return { data: row.id, error: null };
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

async function setupStore(
  client: FakeQuestionsClient,
  canSubmit?: () => boolean,
): Promise<{
  store: QuestionsStore;
  manager: SessionManager;
}> {
  const manager = createSessionManager(
    fakeSessionClient([
      { id: WS_A, displayName: "Alpha" },
      { id: WS_B, displayName: "Beta" },
    ]),
  );
  await manager.init();
  await manager.signIn("owner@example.test", "owner-pass");
  const store = createQuestionsStore({
    client,
    guard: manager,
    ...(canSubmit === undefined ? {} : { canSubmit }),
  });
  return { store, manager };
}

async function loadedStore(
  rows: FakeRow[],
  canSubmit?: () => boolean,
): Promise<{
  client: FakeQuestionsClient;
  store: QuestionsStore;
  manager: SessionManager;
}> {
  const client = new FakeQuestionsClient();
  client.rows = rows;
  const setup = await setupStore(client, canSubmit);
  setup.store.syncSelection(WS_A);
  await flush();
  return { client, ...setup };
}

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
    nowMs: NOW,
    inboxSent: [],
    inboxCompose: { draft: "", lockedMessage: null, dedupKey: null, status: "idle", error: null, confirmed: null, conflict: null },
    inboxState: "loaded",
    inboxError: null,
    realtime: liveRealtime(),
    ...overrides,
  };
}

function overviewHandlers(): OverviewHandlers {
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

describe("validateAnswer and deadlineInfo", () => {
  it("mirrors the server trimmed 1..4000 rule", () => {
    expect(validateAnswer("   ")).toEqual({ trimmed: "", error: expect.any(String) });
    expect(validateAnswer("  hi  ")).toEqual({ trimmed: "hi", error: null });
    expect(validateAnswer("x".repeat(4000)).error).toBeNull();
    expect(validateAnswer(` ${"x".repeat(4001)} `).error).toContain("4000");
  });

  it("labels expired, future, and no-deadline rows without a timed_out status", () => {
    expect(deadlineInfo(questionRow({ timeoutAt: PAST }), NOW).expired).toBe(true);
    expect(deadlineInfo(questionRow({ timeoutAt: PAST }), NOW).label).toContain("Expired");
    const future = deadlineInfo(questionRow({ timeoutAt: "2026-12-20T13:30:00.000Z" }), NOW);
    expect(future.expired).toBe(false);
    expect(future.label).toContain("remaining");
    expect(deadlineInfo(questionRow({ timeoutAt: null }), NOW).label).toBe("No deadline");
  });
});

describe("fetchPendingQuestions mapping", () => {
  it("scopes by workspace and pending status and maps schema fields", async () => {
    const client = new FakeQuestionsClient();
    client.rows = [
      { ...questionRow({ id: 2, prompt: "Second", createdAt: "2026-12-20T11:00:00.000Z" }), workspaceId: WS_A },
      { ...questionRow({ id: 1, prompt: "First", askingAgentId: null, sessionId: null, timeoutAt: null }), workspaceId: WS_A },
      { ...questionRow({ id: 3, status: "answered", answer: "done" }), workspaceId: WS_A },
      { ...questionRow({ id: 4, prompt: "Foreign pending" }), workspaceId: WS_B },
    ];
    const { questions, error } = await fetchPendingQuestions(client, WS_A);
    expect(error).toBeNull();
    expect(questions.map((q) => q.id)).toEqual([1, 2]);
    expect(questions[0]).toMatchObject({
      prompt: "First",
      askingAgentId: null,
      sessionId: null,
      timeoutAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
    });
  });
});

describe("questions store submit paths", () => {
  it("sends exactly one RPC with the guarded operation arguments and records a mine outcome", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow(), workspaceId: WS_A },
    ]);
    const result = await store.submitAnswer(7, "  ship option two  ");
    expect(result).toBe("answered-mine");
    expect(client.rpcCalls).toEqual([
      {
        fn: "owner_answer_question",
        args: { p_workspace_id: WS_A, p_question_id: 7, p_answer: "ship option two" },
      },
    ]);
    const submit = store.getSnapshot().submitById[7]!;
    expect(submit.outcomeKind).toBe("answered-mine");
    expect(submit.outcomeAnswer).toBe("ship option two");
    expect(submit.submitting).toBe(false);
  });

  it("rejects blank and oversize answers client-side with no RPC call and keeps the draft", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow(), workspaceId: WS_A },
    ]);
    expect(await store.submitAnswer(7, "   ")).toBe("validation-error");
    expect(store.getSnapshot().submitById[7]?.draft).toBe("   ");
    expect(store.getSnapshot().submitById[7]?.error).toContain("Enter an answer");
    expect(await store.submitAnswer(7, "x".repeat(4001))).toBe("validation-error");
    expect(store.getSnapshot().submitById[7]?.error).toContain("4000");
    expect(client.rpcCalls).toHaveLength(0);
  });

  it("is single-flight: a concurrent second submit never reaches the RPC", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow(), workspaceId: WS_A },
    ]);
    const gate = deferred<RpcResultLike>();
    client.rpcImpl = () => gate.promise;
    const first = store.submitAnswer(7, "my answer");
    const second = await store.submitAnswer(7, "my answer");
    expect(second).toBe("already-submitting");
    expect(client.rpcCalls).toHaveLength(1);
    expect(store.getSnapshot().submitById[7]?.submitting).toBe(true);
    gate.resolve(client.applyAnswer(client.rpcCalls[0]!.args));
    expect(await first).toBe("answered-mine");
    expect(client.rpcCalls).toHaveLength(1);
  });

  it("reconciles an uncertain throw by readback: stored text matching mine is success", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow(), workspaceId: WS_A },
    ]);
    client.rpcImpl = async (args) => {
      client.applyAnswer(args);
      throw new Error("network lost after commit");
    };
    expect(await store.submitAnswer(7, "landed anyway")).toBe("answered-mine");
    const submit = store.getSnapshot().submitById[7]!;
    expect(submit.outcomeKind).toBe("answered-mine");
    expect(submit.outcomeAnswer).toBe("landed anyway");
  });

  it("reconciles a generic RPC refusal by readback: another stored answer is a conflict, never a success", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow(), workspaceId: WS_A },
    ]);
    client.rpcImpl = async (args) => {
      void args;
      const row = client.rows[0]!;
      row.status = "answered";
      row.answer = "winner text";
      return { data: null, error: { message: "operation not permitted for this workspace" } };
    };
    expect(await store.submitAnswer(7, "loser text")).toBe("answered-conflict");
    const submit = store.getSnapshot().submitById[7]!;
    expect(submit.outcomeKind).toBe("answered-conflict");
    expect(submit.outcomeAnswer).toBe("winner text");
    expect(submit.error).toBeNull();
  });

  it("keeps a still-pending readback retryable with the draft preserved", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow(), workspaceId: WS_A },
    ]);
    client.rpcImpl = async () => ({
      data: null,
      error: { message: "operation not permitted for this workspace" },
    });
    expect(await store.submitAnswer(7, "try again later")).toBe("retryable-error");
    const submit = store.getSnapshot().submitById[7]!;
    expect(submit.outcomeKind).toBe("none");
    expect(submit.draft).toBe("try again later");
    expect(submit.error).toContain("could not be confirmed");
    expect(submit.submitting).toBe(false);
  });

  it("does not call the RPC for an expired question", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow({ timeoutAt: PAST }), workspaceId: WS_A },
    ]);
    expect(await store.submitAnswer(7, "too late")).toBe("not-actionable");
    expect(client.rpcCalls).toHaveLength(0);
    expect(store.getSnapshot().submitById[7]?.error).toContain("expired");
  });

  it("drops a late RPC result after a workspace switch", async () => {
    const { client, store } = await loadedStore([
      { ...questionRow({ id: 7 }), workspaceId: WS_A },
      { ...questionRow({ id: 9, prompt: "Beta question" }), workspaceId: WS_B },
    ]);
    const gate = deferred<RpcResultLike>();
    client.rpcImpl = () => gate.promise;
    const pending = store.submitAnswer(7, "alpha answer");
    store.syncSelection(WS_B);
    await flush();
    gate.resolve({ data: 7, error: null });
    expect(await pending).toBe("dropped");
    const snapshot = store.getSnapshot();
    expect(snapshot.workspaceId).toBe(WS_B);
    expect(snapshot.questions.map((q) => q.id)).toEqual([9]);
    expect(snapshot.submitById[7]).toBeUndefined();
  });

  it("drops a late RPC result after sign-out (epoch moved on)", async () => {
    const { client, store, manager } = await loadedStore([
      { ...questionRow({ id: 7 }), workspaceId: WS_A },
    ]);
    const gate = deferred<RpcResultLike>();
    client.rpcImpl = () => gate.promise;
    const pending = store.submitAnswer(7, "alpha answer");
    await manager.signOut();
    store.invalidate();
    gate.resolve({ data: 7, error: null });
    expect(await pending).toBe("dropped");
    const snapshot = store.getSnapshot();
    expect(snapshot.workspaceId).toBeNull();
    expect(snapshot.state).toBe("idle");
    expect(snapshot.submitById[7]).toBeUndefined();
  });
});

describe("questions section rendering", () => {
  it("shows an expired pending question as not actionable: no form, Expired label, status stays pending", () => {
    const view = overviewView(
      overviewModel({
        questions: [questionRow({ timeoutAt: "2026-12-20T11:00:00.000Z" })],
      }),
      overviewHandlers(),
    );
    document.body.append(view);
    const row = view.querySelector<HTMLElement>(".question-row")!;
    expect(row.dataset.expired).toBe("true");
    expect(row.dataset.status).toBe("pending");
    expect(row.querySelector("form")).toBeNull();
    expect(row.querySelector("textarea")).toBeNull();
    expect(row.textContent).toContain("Expired");
    expect(row.textContent).toContain("can no longer be answered");
    expect(row.textContent).not.toContain("timed_out");
    document.body.replaceChildren();
  });

  it("shows a labelled answer form with character count for a live question and forwards submits", async () => {
    const handlers = overviewHandlers();
    const view = overviewView(
      overviewModel({
        questions: [questionRow({ timeoutAt: "2026-12-20T13:30:00.000Z" })],
      }),
      handlers,
    );
    document.body.append(view);
    const row = view.querySelector<HTMLElement>(".question-row")!;
    expect(row.dataset.expired).toBe("false");
    expect(row.textContent).toContain("remaining");
    const label = row.querySelector<HTMLLabelElement>("label");
    const textarea = row.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(label?.htmlFor).toBe(textarea.id);
    expect(label?.textContent).toBe("Your answer");
    expect(row.querySelector(".question-count")?.textContent).toBe("0 / 4000 characters");

    textarea.value = "option two";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(handlers.onQuestionDraftChange).toHaveBeenCalledWith(7, "option two");
    expect(row.querySelector(".question-count")?.textContent).toBe("10 / 4000 characters");

    const form = row.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(handlers.onSubmitQuestion).toHaveBeenCalledWith(7, "option two");
    document.body.replaceChildren();
  });

  it("renders the prompt and stored answers as text, never markup", () => {
    const hostile = `<img src="x" onerror="alert(1)"><b>bold</b>`;
    const view = overviewView(
      overviewModel({
        questions: [questionRow({ prompt: hostile })],
        questionSubmitById: {
          7: {
            draft: "",
            submitting: false,
            error: null,
            outcomeKind: "answered-conflict",
            outcomeAnswer: "<script>alert(2)</script>",
          },
        },
      }),
      overviewHandlers(),
    );
    document.body.append(view);
    const conflictRow = view.querySelector<HTMLElement>(".question-row")!;
    expect(conflictRow.dataset.status).toBe("answered");
    expect(conflictRow.querySelector(".question-deadline")?.textContent).toBe("Answered");
    expect(conflictRow.textContent).not.toContain("Pending");
    expect(view.querySelector(".question-prompt")?.textContent).toBe(hostile);
    expect(view.querySelector(".question-outcome-answer")?.textContent).toBe(
      "<script>alert(2)</script>",
    );
    expect(view.querySelector("img")).toBeNull();
    expect(view.querySelector("b")).toBeNull();
    expect(view.querySelector("script")).toBeNull();
    expect(view.querySelector(".question-outcome-conflict")?.textContent).toContain(
      "Already answered",
    );
    document.body.replaceChildren();
  });

  it("shows a mine outcome with the stored answer and no form", () => {
    const view = overviewView(
      overviewModel({
        questions: [questionRow()],
        questionSubmitById: {
          7: {
            draft: "mine",
            submitting: false,
            error: null,
            outcomeKind: "answered-mine",
            outcomeAnswer: "mine",
          },
        },
      }),
      overviewHandlers(),
    );
    document.body.append(view);
    const row = view.querySelector<HTMLElement>(".question-row")!;
    expect(row.dataset.status).toBe("answered");
    expect(row.querySelector(".question-deadline")?.textContent).toBe("Answered");
    expect(row.textContent).not.toContain("Pending");
    expect(row.querySelector("form")).toBeNull();
    expect(row.querySelector(".question-outcome-mine")?.textContent).toContain("Your answer was recorded.");
    expect(row.querySelector(".question-outcome-answer")?.textContent).toBe("mine");
    document.body.replaceChildren();
  });
});

describe("live-connection submit gate", () => {
  it("refuses the RPC while not live, keeps the draft, and surfaces the blocked reason", async () => {
    const { client, store } = await loadedStore(
      [{ ...questionRow(), workspaceId: WS_A }],
      () => false,
    );
    expect(await store.submitAnswer(7, "draft answer")).toBe("not-actionable");
    expect(client.rpcCalls).toHaveLength(0);
    const submit = store.getSnapshot().submitById[7]!;
    expect(submit.draft).toBe("draft answer");
    expect(submit.submitting).toBe(false);
    expect(submit.error).toContain("not sent");
  });

  it("sends normally once the gate opens", async () => {
    let allowed = false;
    const { client, store } = await loadedStore(
      [{ ...questionRow(), workspaceId: WS_A }],
      () => allowed,
    );
    expect(await store.submitAnswer(7, "first try")).toBe("not-actionable");
    allowed = true;
    expect(await store.submitAnswer(7, "first try")).toBe("answered-mine");
    expect(client.rpcCalls).toHaveLength(1);
  });

  it("disables the answer button with a reason while reconnecting and blocks form submit", () => {
    const blocked = {
      ...liveRealtime(),
      channelState: "reconnecting" as const,
      status: "reconnecting" as const,
      canSubmit: false,
    };
    const handlers = overviewHandlers();
    const view = overviewView(
      overviewModel({
        questions: [questionRow()],
        realtime: blocked,
      }),
      handlers,
    );
    document.body.append(view);
    const button = view.querySelector<HTMLButtonElement>(".question-submit")!;
    expect(button.disabled).toBe(true);
    expect(view.querySelector(".question-blocked")?.textContent).toContain("Reconnecting");
    const textarea = view.querySelector<HTMLTextAreaElement>(".question-answer-input")!;
    expect(textarea.disabled).toBe(false);
    const form = view.querySelector<HTMLFormElement>(".question-answer-form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(handlers.onSubmitQuestion).not.toHaveBeenCalled();
    document.body.replaceChildren();
  });

  it("renders the connection status line with the live freshness time", () => {
    const view = overviewView(overviewModel(), overviewHandlers());
    document.body.append(view);
    const status = view.querySelector<HTMLElement>(".connection-status")!;
    expect(status.dataset.status).toBe("live");
    expect(status.dataset.channelState).toBe("live");
    expect(status.querySelector(".connection-status-label")?.textContent).toBe("Live");
    expect(status.querySelector(".connection-status-detail")?.textContent).toMatch(
      /^Updated \d{2}:\d{2}:\d{2}$/,
    );
    document.body.replaceChildren();
  });
});
