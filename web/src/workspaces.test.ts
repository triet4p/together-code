import { describe, expect, it, vi } from "vitest";
import {
  createSessionManager,
  type SessionManager,
  type SupabaseLike,
  type WorkspaceRef,
} from "./session";
import { overviewView, type OverviewModel } from "./views";
import { initialRealtimeSnapshot, type RealtimeSnapshot } from "./realtime";

function liveRealtime(workspaceId: string): RealtimeSnapshot {
  return {
    ...initialRealtimeSnapshot(),
    signedIn: true,
    userId: "user-1",
    workspaceId,
    channelState: "live",
    status: "live",
    canSubmit: true,
    lastSuccessfulRefreshAt: NOW,
    lastSnapshotAppliedAt: NOW,
  };
}
import {
  createWorkspaceStore,
  deriveAgentHealth,
  fetchAgents,
  formatRelativeAge,
  workspacePickerLabel,
  SELECTED_WORKSPACE_STORAGE_KEY,
  STALE_THRESHOLD_MS,
  type AgentHealthRow,
  type AgentsClientLike,
  type StorageLike,
  type WorkspaceStore,
} from "./workspaces";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const secondsAgo = (s: number): string => new Date(NOW - s * 1_000).toISOString();

function makeAgent(status: string, heartbeatOffsetSec: number | null): AgentHealthRow {
  return {
    agentId: "main",
    role: "main",
    status,
    lastHeartbeatAt: heartbeatOffsetSec === null ? null : secondsAgo(heartbeatOffsetSec),
  };
}

async function flush(): Promise<void> {
  // Drain the microtask chain (guarded fetch resolution) deterministically.
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

class MemoryStorage implements StorageLike {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

type AgentResult = { data: unknown; error: { message: string } | null };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  return Promise.withResolvers<T>();
}

class FakeAgentsClient implements AgentsClientLike {
  calls: string[] = [];
  rowsByWs = new Map<string, unknown[]>();
  errorByWs = new Map<string, string>();
  deferredByWs = new Map<string, Deferred<AgentResult>>();

  resolveDeferred(workspaceId: string): void {
    const pending = this.deferredByWs.get(workspaceId);
    if (pending === undefined) {
      throw new Error(`no deferred fetch for ${workspaceId}`);
    }
    const error = this.errorByWs.get(workspaceId);
    pending.resolve(
      error === undefined
        ? { data: this.rowsByWs.get(workspaceId) ?? [], error: null }
        : { data: null, error: { message: error } },
    );
  }

  from(_table: string) {
    let workspaceId = "";
    let promise: Promise<AgentResult> | null = null;
    const builder = {
      select: (_columns: string) => builder,
      eq: (_column: string, value: string) => {
        workspaceId = value;
        return builder;
      },
      order: (_column: string, _options?: { ascending?: boolean }) => builder,
      then: <TResult1 = AgentResult, TResult2 = never>(
        onFulfilled?: ((value: AgentResult) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): Promise<TResult1 | TResult2> => {
        if (promise === null) {
          this.calls.push(workspaceId);
          const pending = this.deferredByWs.get(workspaceId);
          promise =
            pending !== undefined
              ? pending.promise
              : Promise.resolve(
                  this.errorByWs.has(workspaceId)
                    ? {
                        data: null,
                        error: { message: this.errorByWs.get(workspaceId)! },
                      }
                    : { data: this.rowsByWs.get(workspaceId) ?? [], error: null },
                );
        }
        return promise.then(onFulfilled, onRejected);
      },
    };
    return builder;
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

const WS_A: WorkspaceRef = { id: "ws-alpha-ab12", displayName: "Shared" };
const WS_B: WorkspaceRef = { id: "ws-beta-cd34", displayName: "Shared" };

async function setupStore(options: {
  visible: readonly WorkspaceRef[];
  storedId?: string;
  agentsClient?: FakeAgentsClient;
}): Promise<{
  store: WorkspaceStore;
  storage: MemoryStorage;
  agentsClient: FakeAgentsClient;
  manager: SessionManager;
}> {
  const agentsClient = options.agentsClient ?? new FakeAgentsClient();
  const storage = new MemoryStorage();
  if (options.storedId !== undefined) {
    storage.setItem(SELECTED_WORKSPACE_STORAGE_KEY, options.storedId);
  }
  const manager = createSessionManager(fakeSessionClient(options.visible));
  await manager.init();
  await manager.signIn("owner@example.test", "owner-pass");
  const store = createWorkspaceStore({ client: agentsClient, guard: manager, storage });
  store.syncWorkspaces(options.visible);
  return { store, storage, agentsClient, manager };
}

describe("freshness derivation", () => {
  it("labels a recently beating online row live", () => {
    const derived = deriveAgentHealth(makeAgent("online", 10), NOW);
    expect(derived.effective).toBe("live");
    expect(derived.label).toBe("Live");
    expect(derived.isDerived).toBe(false);
  });

  it("keeps online live at exactly the 30s boundary and derives stale just past it", () => {
    expect(deriveAgentHealth(makeAgent("online", 30), NOW).effective).toBe("live");
    expect(deriveAgentHealth(makeAgent("online", 31), NOW).effective).toBe("derived-stale");
    const justPast = deriveAgentHealth(
      { ...makeAgent("online", 0), lastHeartbeatAt: new Date(NOW - STALE_THRESHOLD_MS - 1).toISOString() },
      NOW,
    );
    expect(justPast.effective).toBe("derived-stale");
    expect(justPast.label).toBe("Stale (derived)");
    expect(justPast.isDerived).toBe(true);
  });

  it("derives stale for an online row with no heartbeat, but never for future heartbeats", () => {
    expect(deriveAgentHealth(makeAgent("online", null), NOW).effective).toBe("derived-stale");
    const future = deriveAgentHealth(
      { ...makeAgent("online", 0), lastHeartbeatAt: new Date(NOW + 60_000).toISOString() },
      NOW,
    );
    expect(future.effective).toBe("live");
    expect(future.ageMs).toBe(0);
  });

  it("shows persisted offline/stale/attention_needed verbatim regardless of age", () => {
    expect(deriveAgentHealth(makeAgent("offline", 300), NOW)).toMatchObject({
      effective: "offline",
      label: "Offline",
      isDerived: false,
    });
    expect(deriveAgentHealth(makeAgent("stale", 300), NOW)).toMatchObject({
      effective: "stale",
      label: "Stale",
      isDerived: false,
    });
    expect(deriveAgentHealth(makeAgent("attention_needed", 300), NOW)).toMatchObject({
      effective: "attention_needed",
      label: "Attention needed",
      isDerived: false,
    });
  });

  it("formats relative ages and treats missing heartbeats as never", () => {
    expect(formatRelativeAge(null, NOW)).toBe("never");
    expect(formatRelativeAge("not-a-date", NOW)).toBe("never");
    expect(formatRelativeAge(secondsAgo(3), NOW)).toBe("just now");
    expect(formatRelativeAge(secondsAgo(12), NOW)).toBe("12s ago");
    expect(formatRelativeAge(secondsAgo(300), NOW)).toBe("5m ago");
    expect(formatRelativeAge(secondsAgo(7_200), NOW)).toBe("2h ago");
    expect(formatRelativeAge(secondsAgo(259_200), NOW)).toBe("3d ago");
  });
});

describe("picker labels", () => {
  it("disambiguates duplicate display names with an id suffix and leaves unique names plain", () => {
    const all = [WS_A, WS_B, { id: "ws-solo-ef56", displayName: "Solo" }];
    expect(workspacePickerLabel(WS_A, all)).toBe("Shared …ab12");
    expect(workspacePickerLabel(WS_B, all)).toBe("Shared …cd34");
    expect(workspacePickerLabel(all[2]!, all)).toBe("Solo");
  });
});

describe("workspace store selection", () => {
  it("falls back to the first visible workspace when the stored id is inaccessible, and persists the fallback", async () => {
    const { store, storage, agentsClient } = await setupStore({
      visible: [WS_A, WS_B],
      storedId: "ws-foreign-9999",
    });
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(WS_A.id);
    expect(storage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)).toBe(WS_A.id);
    expect(agentsClient.calls).toEqual([WS_A.id]);
  });

  it("restores a valid stored selection", async () => {
    const { store } = await setupStore({ visible: [WS_A, WS_B], storedId: WS_B.id });
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(WS_B.id);
  });

  it("selects duplicate-named workspaces by distinct id and persists that id", async () => {
    const agentsClient = new FakeAgentsClient();
    const { store, storage } = await setupStore({ visible: [WS_A, WS_B], agentsClient });
    await flush();
    store.select(WS_B.id);
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(WS_B.id);
    expect(storage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)).toBe(WS_B.id);
    expect(agentsClient.calls.at(-1)).toBe(WS_B.id);
  });

  it("ignores selection of an invisible workspace id", async () => {
    const { store, storage, agentsClient } = await setupStore({ visible: [WS_A] });
    await flush();
    const callsBefore = agentsClient.calls.length;
    store.select("ws-foreign-9999");
    expect(store.getSnapshot().selection?.id).toBe(WS_A.id);
    expect(storage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)).toBe(WS_A.id);
    expect(agentsClient.calls.length).toBe(callsBefore);
  });

  it("clears previous rows synchronously on switch", async () => {
    const agentsClient = new FakeAgentsClient();
    agentsClient.rowsByWs.set(WS_A.id, [
      { agent_id: "main", role: "main", status: "online", last_heartbeat_at: secondsAgo(5) },
    ]);
    const { store } = await setupStore({ visible: [WS_A, WS_B], agentsClient });
    await flush();
    expect(store.getSnapshot().agents.map((agent) => agent.agentId)).toEqual(["main"]);

    agentsClient.deferredByWs.set(WS_B.id, deferred());
    store.select(WS_B.id);
    // No await between select and these reads: clearing must be synchronous.
    expect(store.getSnapshot().agents).toEqual([]);
    expect(store.getSnapshot().agentsState).toBe("loading");

    agentsClient.rowsByWs.set(WS_B.id, [
      { agent_id: "b-main", role: "main", status: "online", last_heartbeat_at: secondsAgo(5) },
    ]);
    agentsClient.resolveDeferred(WS_B.id);
    await flush();
    expect(store.getSnapshot().agents.map((agent) => agent.agentId)).toEqual(["b-main"]);
  });

  it("drops a late fetch for the previous selection after a switch", async () => {
    const agentsClient = new FakeAgentsClient();
    agentsClient.deferredByWs.set(WS_A.id, deferred());
    agentsClient.deferredByWs.set(WS_B.id, deferred());
    agentsClient.rowsByWs.set(WS_A.id, [
      { agent_id: "a-main", role: "main", status: "online", last_heartbeat_at: secondsAgo(5) },
    ]);
    agentsClient.rowsByWs.set(WS_B.id, [
      { agent_id: "b-main", role: "main", status: "online", last_heartbeat_at: secondsAgo(5) },
    ]);
    const { store } = await setupStore({ visible: [WS_A, WS_B], agentsClient });
    store.select(WS_B.id);

    agentsClient.resolveDeferred(WS_B.id);
    await flush();
    expect(store.getSnapshot().agents.map((agent) => agent.agentId)).toEqual(["b-main"]);

    agentsClient.resolveDeferred(WS_A.id);
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(WS_B.id);
    expect(store.getSnapshot().agents.map((agent) => agent.agentId)).toEqual(["b-main"]);
  });

  it("drops an in-flight fetch when the session epoch moves on (sign-out)", async () => {
    const agentsClient = new FakeAgentsClient();
    agentsClient.deferredByWs.set(WS_A.id, deferred());
    agentsClient.rowsByWs.set(WS_A.id, [
      { agent_id: "a-main", role: "main", status: "online", last_heartbeat_at: secondsAgo(5) },
    ]);
    const { store, manager } = await setupStore({ visible: [WS_A], agentsClient });
    await manager.signOut();
    agentsClient.resolveDeferred(WS_A.id);
    await flush();
    expect(store.getSnapshot().agents).toEqual([]);

    store.invalidate();
    expect(store.getSnapshot().selection).toBeNull();
  });

  it("surfaces a fetch error distinctly from empty and recovers on retry", async () => {
    const agentsClient = new FakeAgentsClient();
    agentsClient.errorByWs.set(WS_A.id, "boom");
    const { store } = await setupStore({ visible: [WS_A], agentsClient });
    await flush();
    expect(store.getSnapshot().agentsState).toBe("error");
    expect(store.getSnapshot().agentsError).toBe("boom");
    expect(store.getSnapshot().agents).toEqual([]);

    agentsClient.errorByWs.delete(WS_A.id);
    agentsClient.rowsByWs.set(WS_A.id, [
      { agent_id: "main", role: "main", status: "online", last_heartbeat_at: secondsAgo(5) },
    ]);
    store.retryAgents();
    await flush();
    expect(store.getSnapshot().agentsState).toBe("loaded");
    expect(store.getSnapshot().agents.map((agent) => agent.agentId)).toEqual(["main"]);
  });

  it("clears the persisted selection on invalidate so the next identity does not inherit it", async () => {
    const wsX: WorkspaceRef = { id: "ws-x-1111", displayName: "Xray" };
    const wsY: WorkspaceRef = { id: "ws-y-2222", displayName: "Yankee" };
    // Identity A (member of both, Y listed first) explicitly selects X.
    const { store, storage } = await setupStore({ visible: [wsY, wsX] });
    await flush();
    store.select(wsX.id);
    await flush();
    expect(storage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)).toBe(wsX.id);

    // Sign-out path: default invalidate removes the persisted selection.
    store.invalidate();
    expect(storage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)).toBeNull();
    expect(store.getSnapshot().selection).toBeNull();

    // Identity B (also a member of X, Y still listed first) must resolve to
    // the first visible workspace, never the inherited X.
    store.syncWorkspaces([wsY, wsX]);
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(wsY.id);
    expect(storage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)).toBe(wsY.id);
  });

  it("keeps the persisted selection on invalidate(false) so a same-identity restore survives", async () => {
    const { store, storage } = await setupStore({
      visible: [WS_A, WS_B],
      storedId: WS_B.id,
    });
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(WS_B.id);

    store.invalidate(false);
    expect(store.getSnapshot().selection).toBeNull();
    expect(storage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)).toBe(WS_B.id);

    store.syncWorkspaces([WS_A, WS_B]);
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(WS_B.id);
  });

  it("reports loaded-empty (not error) when a workspace has zero agents", async () => {
    const { store } = await setupStore({ visible: [WS_A] });
    await flush();
    expect(store.getSnapshot().agentsState).toBe("loaded");
    expect(store.getSnapshot().agents).toEqual([]);
  });
});

describe("fetchAgents mapping", () => {
  it("orders main first and maps persisted fields verbatim", async () => {
    const client = new FakeAgentsClient();
    client.rowsByWs.set(WS_A.id, [
      { agent_id: "sub-1", role: "subagent", status: "offline", last_heartbeat_at: secondsAgo(300) },
      { agent_id: "main", role: "main", status: "online", last_heartbeat_at: secondsAgo(5) },
      { agent_id: 42, role: "main", status: "online", last_heartbeat_at: null },
    ]);
    const { agents, error } = await fetchAgents(client, WS_A.id);
    expect(error).toBeNull();
    expect(agents.map((agent) => agent.agentId)).toEqual(["main", "sub-1"]);
    expect(agents[1]).toEqual({
      agentId: "sub-1",
      role: "subagent",
      status: "offline",
      lastHeartbeatAt: secondsAgo(300),
    });
    expect(client.calls).toEqual([WS_A.id]);
  });
});

function baseModel(overrides: Partial<OverviewModel> = {}): OverviewModel {
  return {
    workspaces: [WS_A, WS_B],
    selection: WS_A,
    agents: [],
    agentsState: "loaded",
    agentsError: null,
    board: null,
    boardState: "idle",
    boardError: null,
    questionsError: null,
    nowMs: NOW,
    ...overrides,
    questions: overrides.questions ?? [],
    questionSubmitById: overrides.questionSubmitById ?? {},
    questionsState: overrides.questionsState ?? "loaded",
    inboxSent: overrides.inboxSent ?? [],
    inboxCompose: overrides.inboxCompose ?? { draft: "", lockedMessage: null, dedupKey: null, status: "idle", error: null, confirmed: null, conflict: null },
    inboxState: overrides.inboxState ?? "loaded",
    inboxError: overrides.inboxError ?? null,
    realtime: overrides.realtime ?? liveRealtime(WS_A.id),
  };
}

describe("overview view", () => {
  it("lists duplicate names disambiguated, keyed by distinct ids, and reports selection by id", () => {
    const onSelectWorkspace = vi.fn();
    const view = overviewView(baseModel(), {
      onSelectWorkspace,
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
    });
    document.body.append(view);

    const picker = view.querySelector<HTMLSelectElement>("select#workspace-picker")!;
    const options = [...picker.querySelectorAll("option")];
    expect(options.map((option) => option.value)).toEqual([WS_A.id, WS_B.id]);
    expect(options[0]!.textContent).toContain("Shared");
    expect(options[0]!.textContent).toContain("…ab12");
    expect(options[1]!.textContent).toContain("Shared");
    expect(options[1]!.textContent).toContain("…cd34");
    expect(picker.value).toBe(WS_A.id);
    expect(view.textContent).toContain(WS_A.id);

    picker.value = WS_B.id;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onSelectWorkspace).toHaveBeenCalledWith(WS_B.id);
    document.body.replaceChildren();
  });

  it("renders role, derived/persisted status labels, relative age, and absolute title per agent", () => {
    const view = overviewView(
      baseModel({
        agentsState: "loaded",
        agents: [
          { agentId: "main", role: "main", status: "online", lastHeartbeatAt: secondsAgo(10) },
          { agentId: "sub-1", role: "subagent", status: "online", lastHeartbeatAt: secondsAgo(300) },
          { agentId: "off-1", role: "subagent", status: "offline", lastHeartbeatAt: secondsAgo(300) },
          { agentId: "att-1", role: "subagent", status: "attention_needed", lastHeartbeatAt: secondsAgo(300) },
        ],
      }),
      { onSelectWorkspace: vi.fn(), onRetryAgents: vi.fn(), onRefreshBoard: vi.fn(), onRefreshQuestions: vi.fn(), onQuestionDraftChange: vi.fn(), onSubmitQuestion: vi.fn(), onInboxDraftChange: vi.fn(), onSubmitInbox: vi.fn(), onRetryInbox: vi.fn(), onNewInboxMessage: vi.fn(), onRefreshInbox: vi.fn(), onRefreshRealtime: vi.fn() },
    );
    document.body.append(view);
    const rows = [...view.querySelectorAll<HTMLLIElement>(".agent-row")];
    expect(rows.map((row) => row.dataset.agentId)).toEqual(["main", "sub-1", "off-1", "att-1"]);
    expect(rows.map((row) => row.dataset.health)).toEqual([
      "live",
      "derived-stale",
      "offline",
      "attention_needed",
    ]);
    expect(rows.map((row) => row.dataset.persistedStatus)).toEqual([
      "online",
      "online",
      "offline",
      "attention_needed",
    ]);
    const text = view.textContent ?? "";
    expect(text).toContain("Live");
    expect(text).toContain("Stale (derived)");
    expect(text).toContain("Offline");
    expect(text).toContain("Attention needed");
    const subTime = rows[1]!.querySelector("time")!;
    expect(subTime.textContent).toBe("5m ago");
    expect(subTime.title).toBe(secondsAgo(300));
    document.body.replaceChildren();
  });

  it("shows the zero-agents empty state with an explanation", () => {
    const view = overviewView(baseModel(), { onSelectWorkspace: vi.fn(), onRetryAgents: vi.fn(), onRefreshBoard: vi.fn(), onRefreshQuestions: vi.fn(), onQuestionDraftChange: vi.fn(), onSubmitQuestion: vi.fn(), onInboxDraftChange: vi.fn(), onSubmitInbox: vi.fn(), onRetryInbox: vi.fn(), onNewInboxMessage: vi.fn(), onRefreshInbox: vi.fn(), onRefreshRealtime: vi.fn() });
    expect(view.textContent).toContain("No agents seen yet");
    expect(view.textContent).toContain("heartbeat");
    expect(view.querySelector(".agent-row")).toBeNull();
  });

  it("shows a fetch error with Retry, distinct from empty, and wires the retry", () => {
    const onRetryAgents = vi.fn();
    const view = overviewView(baseModel({ agentsState: "error", agentsError: "boom" }), {
      onSelectWorkspace: vi.fn(),
      onRetryAgents,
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
    });
    document.body.append(view);
    const alert = view.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("boom");
    expect(view.textContent).not.toContain("No agents seen yet");
    const retry = [...view.querySelectorAll("button")].find((button) => button.textContent === "Retry")!;
    retry.click();
    expect(onRetryAgents).toHaveBeenCalledTimes(1);
    document.body.replaceChildren();
  });

  it("shows loading without painting stale rows the model still carries, and only fresh rows after resolve", () => {
    document.body.replaceChildren();
    const staleAgents: AgentHealthRow[] = [
      { agentId: "stale-main", role: "main", status: "online", lastHeartbeatAt: secondsAgo(10) },
      { agentId: "stale-sub", role: "subagent", status: "online", lastHeartbeatAt: secondsAgo(300) },
    ];
    const handlers = { onSelectWorkspace: vi.fn(), onRetryAgents: vi.fn(), onRefreshBoard: vi.fn(), onRefreshQuestions: vi.fn(), onQuestionDraftChange: vi.fn(), onSubmitQuestion: vi.fn(), onInboxDraftChange: vi.fn(), onSubmitInbox: vi.fn(), onRetryInbox: vi.fn(), onNewInboxMessage: vi.fn(), onRefreshInbox: vi.fn(), onRefreshRealtime: vi.fn() };
    // Non-empty model: a regression painting snapshot rows during loading
    // (the state a same-selection refetch produces) must fail here.
    const loadingView = overviewView(
      baseModel({ agentsState: "loading", agents: staleAgents }),
      handlers,
    );
    document.body.append(loadingView);
    expect(loadingView.textContent).toContain("Loading agents");
    expect(loadingView.querySelector(".agent-row")).toBeNull();
    expect(loadingView.textContent).not.toContain("stale-main");
    expect(loadingView.textContent).not.toContain("stale-sub");
    document.body.replaceChildren();

    // After resolve, only the freshly fetched rows paint; the stale ones
    // never flash.
    const loadedView = overviewView(
      baseModel({
        agentsState: "loaded",
        agents: [
          { agentId: "fresh-main", role: "main", status: "online", lastHeartbeatAt: secondsAgo(10) },
        ],
      }),
      handlers,
    );
    document.body.append(loadedView);
    expect(loadedView.textContent).toContain("fresh-main");
    expect(loadedView.textContent).not.toContain("stale-main");
    expect(loadedView.textContent).not.toContain("stale-sub");
    document.body.replaceChildren();
  });
});
