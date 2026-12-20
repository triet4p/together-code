// Owner-authenticated Realtime subscriptions with snapshot reconciliation.
//
// One non-private channel per (identity, selected workspace). Postgres
// change events are INVALIDATION ONLY: payloads are never read or rendered.
// A relevant event schedules a coalesced authorized snapshot refetch through
// the injected `onSnapshot` callback (the stores' own epoch/generation
// guards decide what may be applied).
//
// Channel shape: supabase-js `channel(name, { config: { private: false } })`
// with one `postgres_changes` binding per table, `event: '*'`, and filter
// `workspace_id=eq.<selectedId>`. The filter is an efficiency hint only —
// row-level security is the security boundary and is enforced per event by
// the server, so a foreign workspace's changes are never delivered to this
// client even under a forged filter. Plain (non-private) channels are used
// because the project has no Realtime Authorization policies configured:
// private joins are rejected for every identity (proven in the authorization
// evidence), while the public shape above is the proven-safe one.
//
// Join/snapshot race protocol: on SUBSCRIBED (first join and every rejoin)
// a snapshot refetch starts immediately. Events arriving while a fetch is
// in flight set a dirty flag; when the fetch settles the loop refetches
// again until a fetch completes with no intervening event (bounded, see
// MAX_SNAPSHOT_CHAIN). A fetch that completes while the channel is no
// longer live still applies its snapshot through the stores (stale data),
// but it does NOT advance `lastSuccessfulRefreshAt` — freshness only
// advances on fetches completed while live and online under the current
// generation and session epoch.
//
// Four distinct health signals, never conflated in copy:
// - linkOnline: the browser link hint (`navigator.onLine` + online/offline
//   events). A hint only; it says nothing about the Realtime socket.
// - channelState: the subscription lifecycle (initializing / live /
//   reconnecting / closed-error), driven by subscribe status callbacks.
// - snapshot freshness: `lastSuccessfulRefreshAt` (live completions only)
//   vs `lastSnapshotAppliedAt` (any applied fetch, stale included).
// - agent heartbeat age: derived in workspaces.ts from agent rows; this
//   module does not touch it.
//
// Deletes: filtered DELETE delivery is never trusted for correctness (not
// every table replogues the filtered column). DELETE events — like every
// event — only invalidate; the refetched snapshot is what drops ghost rows.
//
// Reconnect backoff is the realtime library's own; this module schedules no
// polling and no retry timers of its own (the only timer is the 250ms
// invalidation debounce). Credential changes are pushed to Realtime via the
// injected `applyAccessToken` (the stock supabase-js client also propagates
// tokens itself through its access-token callback and auth-event listener;
// the explicit call here keeps the contract visible and testable).

export const REALTIME_TABLES = [
  "agents",
  "plans",
  "tasks",
  "task_dependencies",
  "questions",
  "inbox",
  "events",
] as const;

/** Burst window: events inside it collapse into one snapshot refetch. */
export const INVALIDATION_DEBOUNCE_MS = 250;

/** Hard bound on the dirty-loop refetches that follow one trigger. */
export const MAX_SNAPSHOT_CHAIN = 10;

export type RealtimeChannelState =
  | "idle"
  | "initializing"
  | "live"
  | "reconnecting"
  | "closed-error";

export type RealtimeStatus =
  | "idle"
  | "initializing"
  | "live"
  | "reconnecting"
  | "offline"
  | "closed-error";

export interface RealtimeSnapshot {
  signedIn: boolean;
  userId: string | null;
  workspaceId: string | null;
  linkOnline: boolean;
  channelState: RealtimeChannelState;
  /** Derived display status: offline link overrides the channel state. */
  status: RealtimeStatus;
  /** Last snapshot fetch completed while live; the freshness signal. */
  lastSuccessfulRefreshAt: number | null;
  /** Last snapshot fetch applied at all (stale applies included). */
  lastSnapshotAppliedAt: number | null;
  /** Submit gate: true only when signed in, linked, and channel live. */
  canSubmit: boolean;
  generation: number;
}

export function initialRealtimeSnapshot(): RealtimeSnapshot {
  return {
    signedIn: false,
    userId: null,
    workspaceId: null,
    linkOnline: true,
    channelState: "idle",
    status: "idle",
    lastSuccessfulRefreshAt: null,
    lastSnapshotAppliedAt: null,
    canSubmit: false,
    generation: 0,
  };
}

export interface PostgresChangeFilterLike {
  event: string;
  schema: string;
  table: string;
  filter: string;
}

export interface RealtimeChannelLike {
  on(
    type: "postgres_changes",
    filter: PostgresChangeFilterLike,
    callback: (payload: unknown) => void,
  ): unknown;
  subscribe(callback: (status: string, err?: Error) => void): unknown;
  unsubscribe(): Promise<unknown>;
}

export interface RealtimeClientLike {
  channel(
    name: string,
    opts?: { config?: { private?: boolean } },
  ): RealtimeChannelLike;
  removeChannel(channel: RealtimeChannelLike): Promise<unknown>;
}

/** The slice of a supabase-js client that carries token pushes. */
export interface RealtimeAuthHolderLike {
  realtime?: { setAuth(token?: string | null): Promise<void> };
}

export interface LinkLike {
  isOnline(): boolean;
  subscribe(callback: (online: boolean) => void): () => void;
}

export interface VisibilityLike {
  isVisible(): boolean;
  subscribe(callback: (visible: boolean) => void): () => void;
}

export interface SchedulerLike {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RealtimeGuardLike {
  currentEpoch(): number;
  isCurrent?(epoch: number): boolean;
}

export interface RealtimeSyncInput {
  signedIn: boolean;
  userId: string | null;
  workspaceId: string | null;
}

export interface RealtimeManager {
  subscribe(listener: (snapshot: RealtimeSnapshot) => void): () => void;
  getSnapshot(): RealtimeSnapshot;
  /** Point the manager at the current identity/selection. */
  sync(input: RealtimeSyncInput): void;
  /** Manual refresh: refetch the snapshot now; never forces submit enablement. */
  refreshNow(): Promise<void>;
  /**
   * Credential changed (token refresh / sign-in / sign-out). Applies the
   * token to Realtime; a null token tears the channel down.
   */
  handleCredentialChange(token: string | null): Promise<void>;
  canSubmit(): boolean;
  dispose(): void;
}

export function formatClockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

export function formatClockShort(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export interface ConnectionStatusCopy {
  label: string;
  detail: string;
  blockedReason: string | null;
}

function staleDetail(snapshot: RealtimeSnapshot): string {
  const at = snapshot.lastSuccessfulRefreshAt ?? snapshot.lastSnapshotAppliedAt;
  return at === null
    ? "Showing last known data (stale, not refreshed yet)"
    : `Showing last known data (stale, refreshed ${formatClockShort(at)})`;
}

/** Display copy for the connection status line; signals stay distinct. */
export function connectionStatusCopy(snapshot: RealtimeSnapshot): ConnectionStatusCopy {
  let label: string;
  let detail: string;
  switch (snapshot.status) {
    case "idle":
      label = "Not connected";
      detail = "";
      break;
    case "initializing":
      label = "Connecting…";
      detail = "Waiting for the live connection.";
      break;
    case "live": {
      label = "Live";
      const at = snapshot.lastSuccessfulRefreshAt ?? snapshot.lastSnapshotAppliedAt;
      detail = at === null ? "Waiting for the first update…" : `Updated ${formatClockTime(at)}`;
      break;
    }
    case "reconnecting":
      label = "Reconnecting…";
      detail = staleDetail(snapshot);
      break;
    case "offline":
      label = "Offline";
      detail = staleDetail(snapshot);
      break;
    case "closed-error":
      label = "Connection closed";
      detail = staleDetail(snapshot);
      break;
  }
  let blockedReason: string | null = null;
  if (!snapshot.canSubmit) {
    if (!snapshot.signedIn) {
      blockedReason = "Sign in to send.";
    } else if (!snapshot.linkOnline) {
      blockedReason = "You're offline — sending is paused until the connection returns. Your draft is kept.";
    } else if (snapshot.channelState === "initializing") {
      blockedReason = "Connecting — sending is paused until the live connection is up. Your draft is kept.";
    } else if (snapshot.channelState === "closed-error") {
      blockedReason = "Connection closed — sending is paused. Use Refresh to retry; your draft is kept.";
    } else if (snapshot.channelState === "reconnecting") {
      blockedReason = "Reconnecting — sending is paused until the live connection returns. Your draft is kept.";
    } else {
      blockedReason = "Sending is paused until the live connection is up. Your draft is kept.";
    }
  }
  return { label, detail, blockedReason };
}

/**
 * The authorized snapshot refetch: re-probe visible workspaces first (so a
 * membership loss falls back through the normal selection validation and
 * clears the previous workspace's data), then refetch every dataset for
 * the surviving selection. When membership loss changed the selection, the
 * selection sync has already started loads for the new selection; the
 * explicit refreshes below simply make the whole snapshot awaitable and
 * idempotent (same generation, same source).
 */
export function createSnapshotRefetcher(deps: {
  retryProbe(): Promise<void>;
  getSignedInSelectionId(): string | null;
  refreshAgents(): Promise<void>;
  refreshBoard(): Promise<void>;
  refreshQuestions(): Promise<void>;
  refreshInbox(): Promise<void>;
  /**
   * Link hint gate. While the browser reports no link, the whole refetch is
   * skipped: no membership probe (a network probe failure must never demote
   * a signed-in session to unauthorized and clear its stale view) and no
   * dataset fetches (their error paths would replace stale rows). The
   * stale snapshot stays on screen until the link returns. Defaults to
   * always-online for callers without a link source.
   */
  isOnline?: () => boolean;
}): () => Promise<void> {
  return async (): Promise<void> => {
    if (deps.isOnline !== undefined && !deps.isOnline()) {
      return;
    }
    await deps.retryProbe();
    if (deps.getSignedInSelectionId() === null) {
      return;
    }
    await Promise.all([
      deps.refreshAgents(),
      deps.refreshBoard(),
      deps.refreshQuestions(),
      deps.refreshInbox(),
    ]);
  };
}

function defaultLink(): LinkLike | null {
  if (typeof navigator === "undefined" || typeof window === "undefined") {
    return null;
  }
  return {
    isOnline: () => navigator.onLine,
    subscribe(callback) {
      const onOnline = (): void => callback(true);
      const onOffline = (): void => callback(false);
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      return () => {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      };
    },
  };
}

function defaultVisibility(): VisibilityLike | null {
  if (typeof document === "undefined") {
    return null;
  }
  return {
    isVisible: () => document.visibilityState === "visible",
    subscribe(callback) {
      const onChange = (): void => callback(document.visibilityState === "visible");
      document.addEventListener("visibilitychange", onChange);
      return () => {
        document.removeEventListener("visibilitychange", onChange);
      };
    },
  };
}

export function createRealtimeManager(deps: {
  client: RealtimeClientLike | null;
  guard: RealtimeGuardLike;
  onSnapshot(): Promise<void>;
  applyAccessToken?(token: string | null): Promise<void>;
  link?: LinkLike | null;
  visibility?: VisibilityLike | null;
  scheduler?: SchedulerLike;
  now?: () => number;
  debounceMs?: number;
}): RealtimeManager {
  const scheduler: SchedulerLike = deps.scheduler ?? {
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => {
      globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]);
    },
  };
  const now = deps.now ?? ((): number => Date.now());
  const debounceMs = deps.debounceMs ?? INVALIDATION_DEBOUNCE_MS;
  const link: LinkLike | null = deps.link === undefined ? defaultLink() : deps.link;
  const visibility: VisibilityLike | null =
    deps.visibility === undefined ? defaultVisibility() : deps.visibility;

  let disposed = false;
  let generation = 0;
  let currentKey: string | null = null;
  let signedIn = false;
  let userId: string | null = null;
  let workspaceId: string | null = null;
  let linkOnline = link?.isOnline() ?? true;
  let channelState: RealtimeChannelState = "idle";
  let channel: RealtimeChannelLike | null = null;
  let lastSuccessfulRefreshAt: number | null = null;
  let lastSnapshotAppliedAt: number | null = null;
  let dirty = false;
  let chain: Promise<void> | null = null;
  let debounceHandle: unknown = null;
  const listeners = new Set<(snapshot: RealtimeSnapshot) => void>();

  function isTerminalGen(gen: number): boolean {
    return disposed || gen !== generation;
  }

  function guardCurrent(epoch: number): boolean {
    if (typeof deps.guard.isCurrent === "function") {
      return deps.guard.isCurrent(epoch);
    }
    return deps.guard.currentEpoch() === epoch;
  }

  function snapshot(): RealtimeSnapshot {
    const status: RealtimeStatus =
      currentKey === null ? "idle" : !linkOnline ? "offline" : channelState;
    return {
      signedIn,
      userId,
      workspaceId,
      linkOnline,
      channelState,
      status,
      lastSuccessfulRefreshAt,
      lastSnapshotAppliedAt,
      canSubmit: signedIn && workspaceId !== null && channelState === "live" && linkOnline,
      generation,
    };
  }

  function emit(): void {
    const snap = snapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function cancelDebounce(): void {
    if (debounceHandle !== null) {
      scheduler.clearTimeout(debounceHandle);
      debounceHandle = null;
    }
  }

  function teardownChannel(): void {
    const old = channel;
    channel = null;
    if (old === null) {
      return;
    }
    if (deps.client !== null) {
      try {
        void Promise.resolve(deps.client.removeChannel(old)).catch(() => undefined);
      } catch {
        // Teardown failures must never break a selection/identity change.
      }
    } else {
      try {
        void Promise.resolve(old.unsubscribe()).catch(() => undefined);
      } catch {
        // As above.
      }
    }
  }

  async function runChain(gen: number, epoch: number): Promise<void> {
    let iterations = 0;
    for (;;) {
      dirty = false;
      let ok = true;
      try {
        await deps.onSnapshot();
      } catch {
        ok = false;
      }
      const completedAt = now();
      const current =
        !isTerminalGen(gen) && currentKey !== null && guardCurrent(epoch);
      if (current && ok) {
        lastSnapshotAppliedAt = completedAt;
        if (channelState === "live" && linkOnline) {
          lastSuccessfulRefreshAt = completedAt;
        }
        emit();
      }
      if (!current) {
        return;
      }
      if (!dirty) {
        return;
      }
      if (!linkOnline) {
        // Link dropped mid-chain: stop instead of refetching against a
        // dead network; the applied snapshot above stays labelled stale.
        dirty = false;
        return;
      }
      iterations += 1;
      if (iterations >= MAX_SNAPSHOT_CHAIN) {
        dirty = false;
        return;
      }
    }
  }

  function triggerSnapshot(gen: number): Promise<void> {
    if (!linkOnline && chain === null) {
      // No link: skip the fetch entirely. Running the snapshot (probe +
      // dataset reads) against a dead network can only fail, and those
      // failure paths demote/clear the stale view this app promises to
      // preserve while disconnected. Freshness timestamps stay untouched.
      return Promise.resolve();
    }
    if (chain !== null) {
      dirty = true;
      return chain;
    }
    const epoch = deps.guard.currentEpoch();
    const promise = runChain(gen, epoch).finally(() => {
      if (chain === promise) {
        chain = null;
      }
    });
    chain = promise;
    return promise;
  }

  function onPostgresChange(gen: number): void {
    // Payload is deliberately never read: events only invalidate.
    if (isTerminalGen(gen) || currentKey === null) {
      return;
    }
    if (chain !== null) {
      dirty = true;
      return;
    }
    cancelDebounce();
    debounceHandle = scheduler.setTimeout(() => {
      debounceHandle = null;
      if (isTerminalGen(gen) || currentKey === null) {
        return;
      }
      void triggerSnapshot(gen);
    }, debounceMs);
  }

  function onSubscribeStatus(gen: number, status: string): void {
    if (isTerminalGen(gen) || currentKey === null) {
      return;
    }
    if (status === "SUBSCRIBED") {
      channelState = "live";
      emit();
      // Join/rejoin reconciliation: fetch now; the dirty loop covers any
      // event that lands while this fetch is in flight.
      void triggerSnapshot(gen);
      return;
    }
    if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      if (channelState !== "reconnecting") {
        channelState = "reconnecting";
        emit();
      }
      return;
    }
    if (status === "CLOSED") {
      // The library rejoins after most failures by itself; CLOSED means the
      // channel is done. Foreground/link-return rejoin from here.
      if (channelState !== "closed-error") {
        channelState = "closed-error";
        emit();
      }
    }
  }

  function startChannel(gen: number, targetWorkspaceId: string): void {
    if (deps.client === null) {
      channelState = "closed-error";
      emit();
      return;
    }
    const created = deps.client.channel(`phone-workspace-${targetWorkspaceId}`, {
      config: { private: false },
    });
    channel = created;
    channelState = "initializing";
    emit();
    for (const table of REALTIME_TABLES) {
      created.on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table,
          filter: `workspace_id=eq.${targetWorkspaceId}`,
        },
        () => {
          onPostgresChange(gen);
        },
      );
    }
    created.subscribe((status) => {
      onSubscribeStatus(gen, status);
    });
  }

  function resetSessionState(): void {
    lastSuccessfulRefreshAt = null;
    lastSnapshotAppliedAt = null;
    dirty = false;
  }

  function rejoin(): void {
    if (currentKey === null || workspaceId === null) {
      return;
    }
    generation += 1;
    cancelDebounce();
    teardownChannel();
    chain = null;
    startChannel(generation, workspaceId);
  }

  const unsubscribeLink = link?.subscribe((online) => {
    if (disposed) {
      return;
    }
    linkOnline = online;
    emit();
    if (!online) {
      return;
    }
    if (channelState === "closed-error") {
      rejoin();
      return;
    }
    if (currentKey !== null && channelState === "live") {
      // Link return with a still-live channel: changes may have happened
      // while the link was down that no event covered, so reconcile with
      // a snapshot. Coalesced/generation-guarded like every other trigger.
      void triggerSnapshot(generation);
    }
  });
  const unsubscribeVisibility = visibility?.subscribe((visible) => {
    if (disposed || !visible || currentKey === null) {
      return;
    }
    if (channelState === "closed-error") {
      rejoin();
      return;
    }
    // Foreground return: refetch and (via the channel above) ensure the
    // subscription is alive. A fetch in flight absorbs this as dirty.
    void triggerSnapshot(generation);
  });

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return snapshot();
    },

    sync(input) {
      if (disposed) {
        return;
      }
      const nextKey =
        input.signedIn && input.workspaceId !== null
          ? `${input.userId ?? ""}:${input.workspaceId}`
          : null;
      if (nextKey === currentKey) {
        return;
      }
      generation += 1;
      cancelDebounce();
      teardownChannel();
      chain = null;
      currentKey = nextKey;
      signedIn = input.signedIn;
      userId = input.signedIn ? input.userId : null;
      workspaceId = nextKey === null ? null : input.workspaceId;
      resetSessionState();
      if (nextKey === null) {
        channelState = "idle";
        emit();
        return;
      }
      startChannel(generation, input.workspaceId as string);
    },

    refreshNow() {
      if (disposed || currentKey === null) {
        return Promise.resolve();
      }
      if (channelState === "closed-error") {
        // The blocked copy promises "Use Refresh to retry": make it true.
        // Tear the terminal channel down, recreate it, and snapshot (the
        // SUBSCRIBED callback will reconcile again through the dirty loop
        // if this fetch is still in flight).
        rejoin();
        return triggerSnapshot(generation);
      }
      return triggerSnapshot(generation);
    },

    async handleCredentialChange(token) {
      if (disposed) {
        return;
      }
      if (deps.applyAccessToken !== undefined) {
        try {
          await deps.applyAccessToken(token);
        } catch {
          // A failed explicit push is not fatal: the client's own token
          // callback/rotation remains in effect.
        }
      }
      if (token === null && currentKey !== null) {
        generation += 1;
        cancelDebounce();
        teardownChannel();
        chain = null;
        currentKey = null;
        signedIn = false;
        userId = null;
        workspaceId = null;
        channelState = "idle";
        resetSessionState();
        emit();
      }
    },

    canSubmit() {
      return snapshot().canSubmit;
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      generation += 1;
      cancelDebounce();
      teardownChannel();
      chain = null;
      unsubscribeLink?.();
      unsubscribeVisibility?.();
      listeners.clear();
    },
  };
}
