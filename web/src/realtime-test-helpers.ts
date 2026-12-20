import {
  createRealtimeManager,
  type LinkLike,
  type PostgresChangeFilterLike,
  type RealtimeChannelLike,
  type RealtimeClientLike,
  type RealtimeGuardLike,
  type SchedulerLike,
  type VisibilityLike,
} from "./realtime";

export const WS_A = "ws-alpha";
export const WS_B = "ws-beta";
export const T0 = Date.parse("2026-12-20T12:00:00.000Z");

export async function flush(): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await Promise.resolve();
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

export function deferred(): Deferred {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, resolve };
}

export class FakeScheduler implements SchedulerLike {
  scheduledDelays: number[] = [];
  private pending = new Map<number, { fn: () => void; ms: number }>();
  private nextId = 1;

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.pending.set(id, { fn: callback, ms });
    this.scheduledDelays.push(ms);
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  runAll(): void {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const entry of due) {
      entry.fn();
    }
  }
}

export class FakeLink implements LinkLike {
  online = true;
  private listeners = new Set<(online: boolean) => void>();

  isOnline(): boolean {
    return this.online;
  }

  subscribe(callback: (online: boolean) => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  setOnline(online: boolean): void {
    this.online = online;
    for (const listener of this.listeners) {
      listener(online);
    }
  }
}

export class FakeVisibility implements VisibilityLike {
  visible = true;
  private listeners = new Set<(visible: boolean) => void>();

  isVisible(): boolean {
    return this.visible;
  }

  subscribe(callback: (visible: boolean) => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    for (const listener of this.listeners) {
      listener(visible);
    }
  }
}

interface RecordedBinding {
  filter: PostgresChangeFilterLike;
  callback: (payload: unknown) => void;
}

export class FakeChannel implements RealtimeChannelLike {
  bindings: RecordedBinding[] = [];
  subscribeCallback: ((status: string, err?: Error) => void) | null = null;
  unsubscribed = false;

  on(
    _type: "postgres_changes",
    filter: PostgresChangeFilterLike,
    callback: (payload: unknown) => void,
  ): unknown {
    this.bindings.push({ filter, callback });
    return this;
  }

  subscribe(callback: (status: string, err?: Error) => void): unknown {
    this.subscribeCallback = callback;
    return this;
  }

  unsubscribe(): Promise<unknown> {
    this.unsubscribed = true;
    return Promise.resolve("ok");
  }

  emitStatus(status: string): void {
    this.subscribeCallback?.(status);
  }

  emitPayload(payload: unknown, bindingIndex = 0): void {
    this.bindings[bindingIndex]?.callback(payload);
  }
}

export class FakeRealtimeClient implements RealtimeClientLike {
  channels: FakeChannel[] = [];
  channelNames: string[] = [];
  channelOpts: unknown[] = [];
  removed: FakeChannel[] = [];

  channel(name: string, opts?: { config?: { private?: boolean } }): RealtimeChannelLike {
    const created = new FakeChannel();
    this.channels.push(created);
    this.channelNames.push(name);
    this.channelOpts.push(opts);
    return created;
  }

  removeChannel(channel: RealtimeChannelLike): Promise<unknown> {
    this.removed.push(channel as FakeChannel);
    return Promise.resolve("ok");
  }
}

export class FakeGuard implements RealtimeGuardLike {
  epoch = 7;

  currentEpoch(): number {
    return this.epoch;
  }

  isCurrent(candidate: number): boolean {
    return candidate === this.epoch;
  }
}

export class FakeSnapshotSource {
  calls = 0;
  manual = false;
  pending: Deferred[] = [];
  onFetch: (() => void) | null = null;

  fetch = async (): Promise<void> => {
    this.calls += 1;
    this.onFetch?.();
    if (this.manual) {
      const d = deferred();
      this.pending.push(d);
      await d.promise;
    }
  };

  resolveNext(): void {
    this.pending.shift()?.resolve();
  }
}

export interface Harness {
  manager: ReturnType<typeof createRealtimeManager>;
  client: FakeRealtimeClient;
  scheduler: FakeScheduler;
  link: FakeLink;
  visibility: FakeVisibility;
  source: FakeSnapshotSource;
  guard: FakeGuard;
  appliedTokens: (string | null)[];
  setNow(ms: number): void;
  syncA(): void;
  channel(): FakeChannel;
}

export function setup(): Harness {
  const client = new FakeRealtimeClient();
  const scheduler = new FakeScheduler();
  const link = new FakeLink();
  const visibility = new FakeVisibility();
  const source = new FakeSnapshotSource();
  const guard = new FakeGuard();
  const appliedTokens: (string | null)[] = [];
  let currentNow = T0;
  const manager = createRealtimeManager({
    client,
    guard,
    onSnapshot: source.fetch,
    applyAccessToken: async (token) => {
      appliedTokens.push(token);
    },
    link,
    visibility,
    scheduler,
    now: () => currentNow,
  });
  return {
    manager,
    client,
    scheduler,
    link,
    visibility,
    source,
    guard,
    appliedTokens,
    setNow(ms: number) {
      currentNow = ms;
    },
    syncA() {
      manager.sync({ signedIn: true, userId: "user-1", workspaceId: WS_A });
    },
    channel() {
      const ch = this.client.channels[this.client.channels.length - 1];
      if (ch === undefined) {
        throw new Error("no channel created");
      }
      return ch;
    },
  };
}

export async function goLive(h: Harness): Promise<void> {
  h.syncA();
  h.channel().emitStatus("SUBSCRIBED");
  await flush();
}

