import { describe, expect, it } from "vitest";
import {
  connectionStatusCopy,
  createSnapshotRefetcher,
  formatClockShort,
  MAX_SNAPSHOT_CHAIN,
} from "./realtime";
import {
  createWorkspaceStore,
  type AgentsClientLike,
  type AgentsQueryLike,
} from "./workspaces";
import { flush, goLive, setup, T0, WS_A } from "./realtime-test-helpers";

describe("snapshot refetcher membership loss", () => {
  it("falls back and clears when the re-probe finds no visible selection", async () => {
    let agentFetches = 0;
    const agentsQuery = {
      select: () => agentsQuery,
      eq: () => agentsQuery,
      order: () => agentsQuery,
      then: (resolve: (v: { data: unknown; error: null }) => void) => {
        agentFetches += 1;
        resolve({
          data: [
            {
              agent_id: "main",
              role: "main",
              status: "online",
              last_heartbeat_at: new Date(T0).toISOString(),
            },
          ],
          error: null,
        });
      },
    } as unknown as AgentsQueryLike;
    const agentsClient: AgentsClientLike = {
      from: () => agentsQuery,
    };
    const guard = {
      currentEpoch: () => 0,
      runGuarded: async <T>(epoch: number, work: () => Promise<T>) => {
        void epoch;
        return { status: "ok" as const, value: await work() };
      },
    };
    const store = createWorkspaceStore({ client: agentsClient, guard, storage: null });
    store.syncWorkspaces([{ id: WS_A, displayName: "Alpha" }]);
    await flush();
    expect(store.getSnapshot().selection?.id).toBe(WS_A);
    expect(store.getSnapshot().agents).toHaveLength(1);
    expect(agentFetches).toBe(1);

    let membershipGone = false;
    let signedIn = true;
    const refetcher = createSnapshotRefetcher({
      retryProbe: async () => {
        if (membershipGone) {
          // Mirrors the session-loss path: the probe finds no membership,
          // the manager leaves signed-in, and the store invalidates.
          signedIn = false;
          store.invalidate();
        }
      },
      getSignedInSelectionId: () =>
        signedIn ? (store.getSnapshot().selection?.id ?? null) : null,
      refreshAgents: () => store.refreshAgents(),
      refreshBoard: async () => undefined,
      refreshQuestions: async () => undefined,
      refreshInbox: async () => undefined,
    });

    await refetcher();
    expect(agentFetches).toBeGreaterThan(1);
    const fetchesWhileMember = agentFetches;

    membershipGone = true;
    await refetcher();
    expect(store.getSnapshot().selection).toBeNull();
    expect(store.getSnapshot().agents).toEqual([]);
    expect(agentFetches).toBe(fetchesWhileMember);
  });

  it("skips the probe and all fetches while offline, but still demotes on an online probe failure", async () => {
    let agentFetches = 0;
    const agentsQuery = {
      select: () => agentsQuery,
      eq: () => agentsQuery,
      order: () => agentsQuery,
      then: (resolve: (v: { data: unknown; error: null }) => void) => {
        agentFetches += 1;
        resolve({
          data: [
            {
              agent_id: "main",
              role: "main",
              status: "online",
              last_heartbeat_at: new Date(T0).toISOString(),
            },
          ],
          error: null,
        });
      },
    } as unknown as AgentsQueryLike;
    const guard = {
      currentEpoch: () => 0,
      runGuarded: async <T>(epoch: number, work: () => Promise<T>) => {
        void epoch;
        return { status: "ok" as const, value: await work() };
      },
    };
    const store = createWorkspaceStore({
      client: { from: () => agentsQuery } as AgentsClientLike,
      guard,
      storage: null,
    });
    store.syncWorkspaces([{ id: WS_A, displayName: "Alpha" }]);
    await flush();
    expect(store.getSnapshot().agents).toHaveLength(1);

    let online = false;
    let probeCalls = 0;
    let signedIn = true;
    const refetcher = createSnapshotRefetcher({
      isOnline: () => online,
      retryProbe: async () => {
        probeCalls += 1;
        // Mirrors the session probe-error path: demote + invalidate.
        signedIn = false;
        store.invalidate();
      },
      getSignedInSelectionId: () =>
        signedIn ? (store.getSnapshot().selection?.id ?? null) : null,
      refreshAgents: () => store.refreshAgents(),
      refreshBoard: async () => undefined,
      refreshQuestions: async () => undefined,
      refreshInbox: async () => undefined,
    });

    // Offline: no probe (so no demotion), stale rows retained.
    await refetcher();
    expect(probeCalls).toBe(0);
    expect(store.getSnapshot().selection?.id).toBe(WS_A);
    expect(store.getSnapshot().agents).toHaveLength(1);
    expect(agentFetches).toBe(1);

    // Online: the probe runs and its failure still demotes (unchanged).
    online = true;
    await refetcher();
    expect(probeCalls).toBe(1);
    expect(store.getSnapshot().selection).toBeNull();
    expect(store.getSnapshot().agents).toEqual([]);
  });
});

describe("offline and closed-error recovery", () => {
  it("manual Refresh while offline attempts no fetch and leaves freshness untouched", async () => {
    const h = setup();
    await goLive(h);
    expect(h.manager.getSnapshot().lastSuccessfulRefreshAt).toBe(T0);
    h.link.setOnline(false);
    h.setNow(T0 + 60_000);
    await h.manager.refreshNow();
    await flush();
    const snap = h.manager.getSnapshot();
    expect(h.source.calls).toBe(1);
    expect(snap.signedIn).toBe(true);
    expect(snap.workspaceId).toBe(WS_A);
    expect(snap.status).toBe("offline");
    expect(snap.lastSuccessfulRefreshAt).toBe(T0);
    expect(snap.lastSnapshotAppliedAt).toBe(T0);
    expect(connectionStatusCopy(snap).detail).toContain(
      `stale, refreshed ${formatClockShort(T0)}`,
    );
  });

  it("foreground return while offline attempts no fetch and keeps the stale view", async () => {
    const h = setup();
    await goLive(h);
    h.link.setOnline(false);
    h.visibility.setVisible(false);
    h.visibility.setVisible(true);
    await flush();
    expect(h.source.calls).toBe(1);
    const snap = h.manager.getSnapshot();
    expect(snap.status).toBe("offline");
    expect(snap.signedIn).toBe(true);
    expect(snap.lastSuccessfulRefreshAt).toBe(T0);
    h.scheduler.runAll();
    await flush();
    expect(h.source.calls).toBe(1);
  });

  it("link return with a still-live channel triggers exactly one snapshot fetch", async () => {
    const h = setup();
    await goLive(h);
    expect(h.source.calls).toBe(1);
    h.link.setOnline(false);
    await flush();
    expect(h.source.calls).toBe(1);
    h.setNow(T0 + 30_000);
    h.link.setOnline(true);
    await flush();
    expect(h.source.calls).toBe(2);
    expect(h.manager.getSnapshot().lastSuccessfulRefreshAt).toBe(T0 + 30_000);
    h.scheduler.runAll();
    await flush();
    expect(h.source.calls).toBe(2);
  });

  it("Refresh in closed-error tears down the dead channel, subscribes a new one, and goes live", async () => {
    const h = setup();
    await goLive(h);
    const dead = h.channel();
    dead.emitStatus("CLOSED");
    expect(h.manager.getSnapshot().channelState).toBe("closed-error");
    expect(connectionStatusCopy(h.manager.getSnapshot()).blockedReason).toContain(
      "Use Refresh to retry",
    );
    await h.manager.refreshNow();
    expect(h.client.removed).toContain(dead);
    expect(h.client.channels).toHaveLength(2);
    const replacement = h.channel();
    expect(replacement).not.toBe(dead);
    expect(replacement.subscribeCallback).not.toBeNull();
    expect(
      replacement.bindings.map((b) => b.filter.filter),
    ).toEqual(replacement.bindings.map(() => `workspace_id=eq.${WS_A}`));
    replacement.emitStatus("SUBSCRIBED");
    await flush();
    const snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("live");
    expect(snap.canSubmit).toBe(true);
    expect(snap.lastSuccessfulRefreshAt).not.toBeNull();
  });
});

describe("snapshot chain bound and epoch discard", () => {
  it("stops after MAX_SNAPSHOT_CHAIN fetches when every fetch is dirtied by a new event", async () => {
    const h = setup();
    h.source.manual = true;
    h.syncA();
    h.channel().emitStatus("SUBSCRIBED");
    // Dirty every fetch: an event lands while each snapshot is in flight.
    for (let i = 0; i < MAX_SNAPSHOT_CHAIN; i += 1) {
      expect(h.source.pending).toHaveLength(1);
      h.channel().emitPayload({ eventType: "UPDATE", new: { id: i } });
      h.source.resolveNext();
      await flush();
    }
    expect(h.source.calls).toBe(MAX_SNAPSHOT_CHAIN);
    expect(h.source.pending).toHaveLength(0);
    expect(h.scheduler.pendingCount).toBe(0);
    const snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("live");
    expect(snap.lastSuccessfulRefreshAt).toBe(T0);
    // Settled: further timer runs fetch nothing (no hang, no loop).
    h.scheduler.runAll();
    await flush();
    expect(h.source.calls).toBe(MAX_SNAPSHOT_CHAIN);
  });

  it("discards a fetch that completes after sign-out under a bumped session epoch", async () => {
    const h = setup();
    h.source.manual = true;
    h.syncA();
    h.channel().emitStatus("SUBSCRIBED");
    expect(h.source.calls).toBe(1);
    h.manager.sync({ signedIn: false, userId: null, workspaceId: null });
    h.guard.epoch += 1;
    h.source.resolveNext();
    await flush();
    const snap = h.manager.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.workspaceId).toBeNull();
    expect(snap.lastSuccessfulRefreshAt).toBeNull();
    expect(snap.lastSnapshotAppliedAt).toBeNull();
    // No dirty-loop continuation after the discarded completion.
    expect(h.source.calls).toBe(1);
  });
});

