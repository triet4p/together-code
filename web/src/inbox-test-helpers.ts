import { vi } from "vitest";
import {
  createInboxStore,
  type InboxClientLike,
  type InboxComposeState,
  type InboxQueryLike,
  type InboxRow,
  type InboxStore,
  type RpcResultLike,
} from "./inbox";
import {
  createSessionManager,
  type SessionManager,
  type SupabaseLike,
  type WorkspaceRef,
} from "./session";
import type { OverviewHandlers, OverviewModel } from "./views";
import { initialRealtimeSnapshot, type RealtimeSnapshot } from "./realtime";

export function liveRealtime(): RealtimeSnapshot {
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

export const NOW = Date.parse("2026-12-20T12:00:00.000Z");
export const WS_A = "ws-alpha";
export const WS_B = "ws-beta";

export function inboxRow(overrides: Partial<InboxRow> = {}): InboxRow {
  return {
    id: 11,
    message: "hello agent",
    status: "pending",
    dedupKey: "seed-key",
    targetAgentId: null,
    targetSessionId: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

export type FakeRow = InboxRow & { workspaceId: string };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  return Promise.withResolvers<T>();
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await Promise.resolve();
  }
}

export class FakeInboxQuery implements InboxQueryLike {
  private filters: Record<string, string | number> = {};

  constructor(
    private readonly client: FakeInboxClient,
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

  limit(): this {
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

export class FakeInboxClient implements InboxClientLike {
  rows: FakeRow[] = [];
  rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  rpcImpl: ((args: Record<string, unknown>) => Promise<RpcResultLike>) | null = null;
  queryError: string | null = null;
  private nextId = 100;

  from(table: string): InboxQueryLike {
    return new FakeInboxQuery(this, table);
  }

  runQuery(table: string, filters: Record<string, string | number>): RpcResultLike {
    if (table !== "inbox") {
      return { data: null, error: { message: `unexpected table ${table}` } };
    }
    if (this.queryError !== null) {
      return { data: null, error: { message: this.queryError } };
    }
    const matched = this.rows.filter((row) => {
      if (filters["workspace_id"] !== undefined && row.workspaceId !== filters["workspace_id"]) {
        return false;
      }
      if (filters["dedup_key"] !== undefined && row.dedupKey !== filters["dedup_key"]) {
        return false;
      }
      return true;
    });
    return {
      data: matched.map((row) => ({
        id: row.id,
        target_agent_id: row.targetAgentId,
        target_session_id: row.targetSessionId,
        message: row.message,
        dedup_key: row.dedupKey,
        status: row.status,
        delivered_at: null,
        acked_at: null,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
      })),
      error: null,
    };
  }

  async rpc(fn: string, args: Record<string, unknown>): Promise<RpcResultLike> {
    this.rpcCalls.push({ fn, args });
    if (this.rpcImpl !== null) {
      return this.rpcImpl(args);
    }
    return this.applyEnqueue(args);
  }

  // Mirrors the deployed RPC: insert trimmed message under the key, or
  // return the existing row id when (workspace_id, dedup_key) collides.
  applyEnqueue(args: Record<string, unknown>): RpcResultLike {
    const workspaceId = String(args["p_workspace_id"]);
    const dedupKey = String(args["p_dedup_key"]).trim();
    const existing = this.rows.find(
      (candidate) => candidate.workspaceId === workspaceId && candidate.dedupKey === dedupKey,
    );
    if (existing !== undefined) {
      return { data: existing.id, error: null };
    }
    const id = this.nextId;
    this.nextId += 1;
    const createdAt = new Date(NOW + id * 1000).toISOString();
    this.rows.push({
      id,
      workspaceId,
      message: String(args["p_message"]).trim(),
      status: "pending",
      dedupKey,
      targetAgentId: args["p_target_agent_id"] === null ? null : String(args["p_target_agent_id"]),
      targetSessionId: null,
      createdAt,
      updatedAt: createdAt,
    });
    return { data: id, error: null };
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

export async function setupStore(
  client: FakeInboxClient,
  canSubmit?: () => boolean,
): Promise<{
  store: InboxStore;
  manager: SessionManager;
  mintedKeys: string[];
}> {
  const manager = createSessionManager(
    fakeSessionClient([
      { id: WS_A, displayName: "Alpha" },
      { id: WS_B, displayName: "Beta" },
    ]),
  );
  await manager.init();
  await manager.signIn("owner@example.test", "owner-pass");
  const mintedKeys: string[] = [];
  const store = createInboxStore({
    client,
    guard: manager,
    mintKey: () => {
      const key = `key-${mintedKeys.length + 1}`;
      mintedKeys.push(key);
      return key;
    },
    ...(canSubmit === undefined ? {} : { canSubmit }),
  });
  return { store, manager, mintedKeys };
}

export async function loadedStore(
  rows: FakeRow[] = [],
  canSubmit?: () => boolean,
): Promise<{
  client: FakeInboxClient;
  store: InboxStore;
  manager: SessionManager;
  mintedKeys: string[];
}> {
  const client = new FakeInboxClient();
  client.rows = rows;
  const setup = await setupStore(client, canSubmit);
  setup.store.syncSelection(WS_A);
  await flush();
  return { client, ...setup };
}

export function emptyCompose(overrides: Partial<InboxComposeState> = {}): InboxComposeState {
  return {
    draft: "",
    lockedMessage: null,
    dedupKey: null,
    status: "idle",
    error: null,
    confirmed: null,
    conflict: null,
    ...overrides,
  };
}

export function overviewModel(overrides: Partial<OverviewModel> = {}): OverviewModel {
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
    inboxCompose: emptyCompose(),
    inboxState: "loaded",
    inboxError: null,
    realtime: liveRealtime(),
    ...overrides,
  };
}

export function overviewHandlers(): OverviewHandlers {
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
