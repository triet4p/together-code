import { describe, expect, it } from "vitest";
import {
  connectionStatusCopy,
  formatClockShort,
  formatClockTime,
  REALTIME_TABLES,
} from "./realtime";
import { flush, goLive, setup, T0, WS_A, WS_B } from "./realtime-test-helpers";

describe("channel construction", () => {
  it("creates one non-private channel per workspace with workspace filters on every table", async () => {
    const h = setup();
    h.syncA();
    expect(h.client.channels).toHaveLength(1);
    expect(h.client.channelNames[0]).toContain(WS_A);
    expect(h.client.channelOpts[0]).toEqual({ config: { private: false } });
    const ch = h.channel();
    expect(ch.bindings.map((b) => b.filter.table)).toEqual([...REALTIME_TABLES]);
    for (const binding of ch.bindings) {
      expect(binding.filter).toEqual({
        event: "*",
        schema: "public",
        table: binding.filter.table,
        filter: `workspace_id=eq.${WS_A}`,
      });
    }
    const snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("initializing");
    expect(snap.status).toBe("initializing");
    expect(snap.canSubmit).toBe(false);
    expect(h.manager.canSubmit()).toBe(false);
    expect(h.source.calls).toBe(0);
  });
});

describe("subscribe lifecycle and submit gating", () => {
  it("goes live on SUBSCRIBED, fetches a snapshot, and only then allows submits", async () => {
    const h = setup();
    await goLive(h);
    const snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("live");
    expect(snap.status).toBe("live");
    expect(snap.canSubmit).toBe(true);
    expect(h.source.calls).toBe(1);
    expect(snap.lastSuccessfulRefreshAt).toBe(T0);
    expect(snap.lastSnapshotAppliedAt).toBe(T0);
    const copy = connectionStatusCopy(snap);
    expect(copy.label).toBe("Live");
    expect(copy.detail).toBe(`Updated ${formatClockTime(T0)}`);
    expect(copy.blockedReason).toBeNull();
  });

  it("tracks reconnecting and rejoin refetches on every SUBSCRIBED", async () => {
    const h = setup();
    await goLive(h);
    const ch = h.channel();
    ch.emitStatus("CHANNEL_ERROR");
    let snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("reconnecting");
    expect(snap.status).toBe("reconnecting");
    expect(snap.canSubmit).toBe(false);
    expect(connectionStatusCopy(snap).label).toBe("Reconnecting…");
    expect(connectionStatusCopy(snap).detail).toContain(
      `stale, refreshed ${formatClockShort(T0)}`,
    );
    ch.emitStatus("TIMED_OUT");
    expect(h.manager.getSnapshot().channelState).toBe("reconnecting");
    h.setNow(T0 + 60_000);
    ch.emitStatus("SUBSCRIBED");
    await flush();
    snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("live");
    expect(snap.canSubmit).toBe(true);
    expect(h.source.calls).toBe(2);
    expect(snap.lastSuccessfulRefreshAt).toBe(T0 + 60_000);
  });

  it("marks CLOSED as closed-error and rejoins on foreground return", async () => {
    const h = setup();
    await goLive(h);
    h.channel().emitStatus("CLOSED");
    let snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("closed-error");
    expect(snap.status).toBe("closed-error");
    expect(snap.canSubmit).toBe(false);
    expect(connectionStatusCopy(snap).label).toBe("Connection closed");
    h.visibility.setVisible(false);
    h.visibility.setVisible(true);
    expect(h.client.channels).toHaveLength(2);
    expect(h.client.removed).toContain(h.client.channels[0]);
    h.channel().emitStatus("SUBSCRIBED");
    await flush();
    snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("live");
    expect(h.source.calls).toBe(2);
  });

  it("distinguishes an offline link hint from channel health", async () => {
    const h = setup();
    await goLive(h);
    h.link.setOnline(false);
    let snap = h.manager.getSnapshot();
    expect(snap.linkOnline).toBe(false);
    expect(snap.channelState).toBe("live");
    expect(snap.status).toBe("offline");
    expect(snap.canSubmit).toBe(false);
    const copy = connectionStatusCopy(snap);
    expect(copy.label).toBe("Offline");
    expect(copy.detail).toContain(`stale, refreshed ${formatClockShort(T0)}`);
    expect(copy.blockedReason).toContain("offline");
    h.link.setOnline(true);
    snap = h.manager.getSnapshot();
    expect(snap.status).toBe("live");
    expect(snap.canSubmit).toBe(true);
  });

  it("allows submits only in the signed-in live online state across the matrix", async () => {
    const h = setup();
    const seen: [string, boolean][] = [];
    seen.push(["idle signed-out", h.manager.canSubmit()]);
    h.syncA();
    seen.push(["initializing", h.manager.canSubmit()]);
    h.channel().emitStatus("SUBSCRIBED");
    await flush();
    seen.push(["live", h.manager.canSubmit()]);
    h.channel().emitStatus("CHANNEL_ERROR");
    seen.push(["reconnecting", h.manager.canSubmit()]);
    h.channel().emitStatus("SUBSCRIBED");
    await flush();
    seen.push(["live again", h.manager.canSubmit()]);
    h.link.setOnline(false);
    seen.push(["offline link", h.manager.canSubmit()]);
    h.link.setOnline(true);
    h.channel().emitStatus("CLOSED");
    seen.push(["closed-error", h.manager.canSubmit()]);
    h.manager.sync({ signedIn: false, userId: null, workspaceId: null });
    seen.push(["signed out", h.manager.canSubmit()]);
    expect(seen).toEqual([
      ["idle signed-out", false],
      ["initializing", false],
      ["live", true],
      ["reconnecting", false],
      ["live again", true],
      ["offline link", false],
      ["closed-error", false],
      ["signed out", false],
    ]);
  });
});

describe("invalidation behaviour", () => {
  it("coalesces a five-event burst into one refetch after the debounce window", async () => {
    const h = setup();
    await goLive(h);
    expect(h.source.calls).toBe(1);
    const ch = h.channel();
    for (let i = 0; i < 5; i += 1) {
      ch.emitPayload({ eventType: "UPDATE", new: { id: i } }, i % ch.bindings.length);
    }
    expect(h.source.calls).toBe(1);
    expect(h.scheduler.pendingCount).toBe(1);
    expect(h.scheduler.scheduledDelays).toEqual([250, 250, 250, 250, 250]);
    h.scheduler.runAll();
    await flush();
    expect(h.source.calls).toBe(2);
    expect(h.scheduler.pendingCount).toBe(0);
  });

  it("schedules no interval refetch: idle time alone never fetches again", async () => {
    const h = setup();
    await goLive(h);
    h.channel().emitPayload({ eventType: "INSERT", new: { id: 1 } });
    h.scheduler.runAll();
    await flush();
    const calls = h.source.calls;
    for (let i = 0; i < 5; i += 1) {
      h.scheduler.runAll();
      await flush();
    }
    expect(h.source.calls).toBe(calls);
    expect(h.scheduler.scheduledDelays.every((ms) => ms === 250)).toBe(true);
  });

  it("never renders event payload rows: only the refetched snapshot counts", async () => {
    const h = setup();
    const serverRows = ["real task title"];
    let storeRows: string[] = [];
    h.source.onFetch = () => {
      storeRows = [...serverRows];
    };
    await goLive(h);
    expect(storeRows).toEqual(["real task title"]);
    h.channel().emitPayload(
      { eventType: "INSERT", new: { title: "POISON PAYLOAD TITLE" } },
      2,
    );
    h.scheduler.runAll();
    await flush();
    expect(storeRows).toEqual(["real task title"]);
    expect(JSON.stringify(h.manager.getSnapshot())).not.toContain("POISON");
    expect(JSON.stringify(storeRows)).not.toContain("POISON");
  });

  it("drops ghost rows via the refetched snapshot after a DELETE event", async () => {
    const h = setup();
    const serverRows = ["kept task", "ghost task"];
    let storeRows: string[] = [];
    h.source.onFetch = () => {
      storeRows = [...serverRows];
    };
    await goLive(h);
    expect(storeRows).toEqual(["kept task", "ghost task"]);
    // The row is deleted server-side; the DELETE event only invalidates.
    serverRows.splice(1, 1);
    h.channel().emitPayload(
      { eventType: "DELETE", old: { title: "ghost task" } },
      2,
    );
    h.scheduler.runAll();
    await flush();
    expect(storeRows).toEqual(["kept task"]);
  });
});

describe("join/snapshot race protocol", () => {
  it("refetches again when an event lands during the join snapshot fetch", async () => {
    const h = setup();
    h.source.manual = true;
    h.syncA();
    h.channel().emitStatus("SUBSCRIBED");
    expect(h.source.calls).toBe(1);
    h.channel().emitPayload({ eventType: "UPDATE", new: { id: 1 } });
    h.source.resolveNext();
    await flush();
    expect(h.source.calls).toBe(2);
    h.setNow(T0 + 5_000);
    h.channel().emitPayload({ eventType: "UPDATE", new: { id: 2 } });
    h.source.resolveNext();
    await flush();
    expect(h.source.calls).toBe(3);
    h.setNow(T0 + 9_000);
    h.source.resolveNext();
    await flush();
    const snap = h.manager.getSnapshot();
    expect(h.source.calls).toBe(3);
    expect(snap.channelState).toBe("live");
    expect(snap.lastSuccessfulRefreshAt).toBe(T0 + 9_000);
  });

  it("applies a fetch that completes after disconnect as stale without advancing freshness", async () => {
    const h = setup();
    await goLive(h);
    expect(h.manager.getSnapshot().lastSuccessfulRefreshAt).toBe(T0);
    h.source.manual = true;
    h.channel().emitPayload({ eventType: "UPDATE", new: { id: 1 } });
    h.scheduler.runAll();
    await flush();
    expect(h.source.calls).toBe(2);
    h.channel().emitStatus("CHANNEL_ERROR");
    h.setNow(T0 + 30_000);
    h.source.resolveNext();
    await flush();
    const snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("reconnecting");
    expect(snap.status).toBe("reconnecting");
    expect(snap.canSubmit).toBe(false);
    expect(snap.lastSuccessfulRefreshAt).toBe(T0);
    expect(snap.lastSnapshotAppliedAt).toBe(T0 + 30_000);
    expect(connectionStatusCopy(snap).detail).toContain(
      `stale, refreshed ${formatClockShort(T0)}`,
    );
  });

  it("manual refresh while reconnecting fetches but stays stale and unsubmittable", async () => {
    const h = setup();
    await goLive(h);
    h.channel().emitStatus("CHANNEL_ERROR");
    h.setNow(T0 + 45_000);
    await h.manager.refreshNow();
    const snap = h.manager.getSnapshot();
    expect(h.source.calls).toBe(2);
    expect(snap.channelState).toBe("reconnecting");
    expect(snap.canSubmit).toBe(false);
    expect(snap.lastSuccessfulRefreshAt).toBe(T0);
    expect(snap.lastSnapshotAppliedAt).toBe(T0 + 45_000);
  });

  it("refetches on foreground return while live", async () => {
    const h = setup();
    await goLive(h);
    h.visibility.setVisible(false);
    await flush();
    expect(h.source.calls).toBe(1);
    h.visibility.setVisible(true);
    await flush();
    expect(h.source.calls).toBe(2);
  });
});

describe("workspace switch, sign-out and credentials", () => {
  it("tears down the old channel on switch and ignores its late events", async () => {
    const h = setup();
    await goLive(h);
    const oldChannel = h.channel();
    h.manager.sync({ signedIn: true, userId: "user-1", workspaceId: WS_B });
    expect(h.client.removed).toContain(oldChannel);
    expect(h.client.channels).toHaveLength(2);
    const snap = h.manager.getSnapshot();
    expect(snap.workspaceId).toBe(WS_B);
    expect(snap.channelState).toBe("initializing");
    expect(snap.lastSuccessfulRefreshAt).toBeNull();
    expect(snap.lastSnapshotAppliedAt).toBeNull();
    const calls = h.source.calls;
    oldChannel.emitPayload({ eventType: "INSERT", new: { id: 99 } });
    oldChannel.emitStatus("SUBSCRIBED");
    h.scheduler.runAll();
    await flush();
    expect(h.source.calls).toBe(calls);
    expect(h.manager.getSnapshot().channelState).toBe("initializing");
    expect(h.channel().bindings[0]?.filter.filter).toBe(`workspace_id=eq.${WS_B}`);
  });

  it("discards a late snapshot completion from the previous workspace", async () => {
    const h = setup();
    h.source.manual = true;
    h.syncA();
    h.channel().emitStatus("SUBSCRIBED");
    expect(h.source.calls).toBe(1);
    h.manager.sync({ signedIn: true, userId: "user-1", workspaceId: WS_B });
    h.source.resolveNext();
    await flush();
    let snap = h.manager.getSnapshot();
    expect(snap.workspaceId).toBe(WS_B);
    expect(snap.lastSuccessfulRefreshAt).toBeNull();
    expect(snap.lastSnapshotAppliedAt).toBeNull();
    h.source.manual = false;
    h.channel().emitStatus("SUBSCRIBED");
    await flush();
    snap = h.manager.getSnapshot();
    expect(snap.channelState).toBe("live");
    expect(snap.lastSuccessfulRefreshAt).toBe(T0);
  });

  it("tears down on sign-out and ignores later events from the dead channel", async () => {
    const h = setup();
    await goLive(h);
    const ch = h.channel();
    h.manager.sync({ signedIn: false, userId: null, workspaceId: null });
    expect(h.client.removed).toContain(ch);
    const snap = h.manager.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.canSubmit).toBe(false);
    expect(snap.lastSuccessfulRefreshAt).toBeNull();
    const calls = h.source.calls;
    ch.emitPayload({ eventType: "UPDATE", new: { id: 1 } });
    ch.emitStatus("SUBSCRIBED");
    h.scheduler.runAll();
    await flush();
    expect(h.source.calls).toBe(calls);
    expect(h.manager.getSnapshot().channelState).toBe("idle");
  });

  it("pushes credential changes to realtime without recreating the channel", async () => {
    const h = setup();
    await goLive(h);
    await h.manager.handleCredentialChange("tok-2");
    expect(h.appliedTokens).toEqual(["tok-2"]);
    expect(h.client.channels).toHaveLength(1);
    expect(h.client.removed).toHaveLength(0);
    expect(h.manager.getSnapshot().channelState).toBe("live");
    await h.manager.handleCredentialChange(null);
    expect(h.appliedTokens).toEqual(["tok-2", null]);
    expect(h.client.removed).toHaveLength(1);
    expect(h.manager.getSnapshot().status).toBe("idle");
    expect(h.manager.getSnapshot().canSubmit).toBe(false);
  });
});
