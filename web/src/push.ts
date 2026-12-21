// Web Push subscription lifecycle for this device.
//
// Feature detection is honest: unsupported browsers and builds without a
// configured VAPID public key report their state instead of pretending.
// Subscribing happens only from a user gesture (the opt-in card button):
// permission is requested, then a PushManager subscription is created and
// its endpoint/keys are upserted as one row bound to the signed-in user
// and the selected workspace. Endpoint and key material are secrets:
// they are never stored in snapshots, rendered, or logged.
//
// Sign-out unsubscribes first (browser + server row, while the auth
// session is still valid) so a signed-out device stops receiving pushes;
// the session manager awaits that hook but signs out regardless of its
// outcome.

export type PushStateKind =
  | "unsupported"
  | "unconfigured"
  | "default"
  | "granted"
  | "denied"
  | "subscribed"
  | "error";

export interface PushSnapshot {
  kind: PushStateKind;
  boundWorkspaceId: string | null;
  busy: boolean;
  error: string | null;
}

export interface PushQueryResult {
  data: unknown;
  error: { message: string } | null;
}

export interface PushSubscriptionRow {
  user_id: string;
  workspace_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string;
}

export interface PushDataClientLike {
  from(table: string): {
    upsert(
      row: PushSubscriptionRow,
      options: { onConflict: string },
    ): PromiseLike<PushQueryResult>;
    delete(): {
      eq(column: string, value: string): PromiseLike<PushQueryResult>;
    };
    select(columns: string): {
      eq(column: string, value: string): PromiseLike<PushQueryResult>;
    };
  };
}

export interface PushSubscriptionLike {
  endpoint: string;
  unsubscribe(): Promise<boolean>;
  toJSON(): { endpoint?: string; keys?: { p256dh?: string; auth?: string } } | null;
  options?: { applicationServerKey?: ArrayBuffer | null };
}

export interface PushRegistrationLike {
  pushManager: {
    getSubscription(): Promise<PushSubscriptionLike | null>;
    subscribe(options: {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array<ArrayBuffer>;
    }): Promise<PushSubscriptionLike>;
  };
}

export interface PushEnvLike {
  supported: boolean;
  permission(): string;
  requestPermission(): Promise<string>;
  getRegistration(): Promise<PushRegistrationLike | null>;
  userAgent: string;
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = globalThis.atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

export function defaultPushEnv(): PushEnvLike {
  const nav = typeof navigator === "undefined" ? null : navigator;
  const supported =
    nav !== null &&
    "serviceWorker" in nav &&
    typeof window !== "undefined" &&
    "PushManager" in window &&
    "Notification" in window;
  return {
    supported,
    permission: () =>
      supported ? (window.Notification.permission as string) : "denied",
    requestPermission: async () =>
      supported
        ? ((await window.Notification.requestPermission()) as string)
        : "denied",
    getRegistration: async () => {
      if (!supported || nav === null) {
        return null;
      }
      try {
        const registration = await nav.serviceWorker.ready;
        return registration as unknown as PushRegistrationLike;
      } catch {
        return null;
      }
    },
    userAgent: nav?.userAgent ?? "",
  };
}

export interface PushManager {
  subscribeToPush(args: {
    workspaceId: string;
    userId: string;
  }): Promise<{ error: string | null }>;
  unsubscribeFromPush(): Promise<{ error: string | null }>;
  /** Sign-out hook: unsubscribes, never rejects, never hangs forever. */
  unsubscribeForSignOut(): Promise<void>;
  refresh(): Promise<PushSnapshot>;
  getSnapshot(): PushSnapshot;
  subscribe(listener: (snapshot: PushSnapshot) => void): () => void;
}

const SIGN_OUT_TIMEOUT_MS = 5000;

/**
 * A plain deferred promise. `Promise.withResolvers` is deliberately not
 * used: it only exists in Safari 17.4+, and iOS/iPadOS 16.4–17.3 are
 * supported push targets where sign-out cleanup must still run.
 */
export function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolveFn: (value: T | PromiseLike<T>) => void = () => undefined;
  let rejectFn: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

/**
 * Re-derive push state whenever the workspace selection appears/changes,
 * so the opt-in card's bound-workspace copy follows the selection.
 */
export function refreshPushOnWorkspaceSelection(
  subscribeSelection: (listener: (selection: { id: string } | null) => void) => void,
  push: { refresh(): Promise<unknown> },
): void {
  subscribeSelection((selection) => {
    if (selection !== null) {
      void push.refresh();
    }
  });
}

export function createPushManager(deps: {
  client: PushDataClientLike | null;
  vapidPublicKey: string | null;
  env?: PushEnvLike;
}): PushManager {
  const env = deps.env ?? defaultPushEnv();
  const vapidKey =
    deps.vapidPublicKey !== null && deps.vapidPublicKey.trim().length > 0
      ? deps.vapidPublicKey.trim()
      : null;
  let lastBoundWorkspaceId: string | null = null;

  function baseKind(): PushStateKind {
    if (!env.supported) {
      return "unsupported";
    }
    if (vapidKey === null) {
      return "unconfigured";
    }
    const permission = env.permission();
    if (permission === "denied") {
      return "denied";
    }
    if (permission === "granted") {
      return "granted";
    }
    return "default";
  }

  let snapshot: PushSnapshot = {
    kind: baseKind(),
    boundWorkspaceId: null,
    busy: false,
    error: null,
  };
  const listeners = new Set<(snap: PushSnapshot) => void>();

  function emit(next: PushSnapshot): void {
    snapshot = next;
    for (const listener of listeners) {
      listener(snapshot);
    }
  }

  function set(patch: Partial<PushSnapshot>): PushSnapshot {
    const next = { ...snapshot, ...patch };
    emit(next);
    return next;
  }

  async function lookupBoundWorkspace(endpoint: string): Promise<string | null> {
    if (deps.client === null) {
      return lastBoundWorkspaceId;
    }
    try {
      const { data, error } = await deps.client
        .from("push_subscriptions")
        .select("workspace_id")
        .eq("endpoint", endpoint);
      if (error !== null || !Array.isArray(data) || data.length === 0) {
        return lastBoundWorkspaceId;
      }
      const first = data[0] as Record<string, unknown>;
      const workspaceId = first["workspace_id"];
      return typeof workspaceId === "string" ? workspaceId : lastBoundWorkspaceId;
    } catch {
      return lastBoundWorkspaceId;
    }
  }

  async function refresh(): Promise<PushSnapshot> {
    const kind = baseKind();
    if (kind === "unsupported" || kind === "unconfigured" || kind === "denied") {
      lastBoundWorkspaceId = null;
      return set({ kind, boundWorkspaceId: null, busy: false, error: null });
    }
    let subscription: PushSubscriptionLike | null = null;
    try {
      const registration = await env.getRegistration();
      subscription =
        registration === null ? null : await registration.pushManager.getSubscription();
    } catch {
      subscription = null;
    }
    if (subscription !== null) {
      const bound = await lookupBoundWorkspace(subscription.endpoint);
      lastBoundWorkspaceId = bound;
      return set({ kind: "subscribed", boundWorkspaceId: bound, busy: false, error: null });
    }
    return set({ kind, boundWorkspaceId: null, busy: false, error: null });
  }

  function keyMatches(subscription: PushSubscriptionLike, expected: Uint8Array<ArrayBuffer>): boolean {
    const actual = subscription.options?.applicationServerKey;
    if (actual === undefined || actual === null) {
      return true;
    }
    const actualBytes = new Uint8Array(actual);
    if (actualBytes.length !== expected.length) {
      return false;
    }
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) {
      diff |= (actualBytes[i] ?? 0) ^ (expected[i] ?? 0);
    }
    return diff === 0;
  }

  async function subscribeToPush(args: {
    workspaceId: string;
    userId: string;
  }): Promise<{ error: string | null }> {
    if (!env.supported) {
      set({ kind: "unsupported", error: "This browser does not support Web Push." });
      return { error: "This browser does not support Web Push." };
    }
    if (vapidKey === null) {
      set({ kind: "unconfigured", error: "Push notifications are not configured." });
      return { error: "Push notifications are not configured." };
    }
    if (deps.client === null) {
      set({ kind: "error", error: "Push notifications are unavailable while signed out." });
      return { error: "Push notifications are unavailable while signed out." };
    }
    set({ busy: true, error: null });
    const permission = await env.requestPermission();
    if (permission !== "granted") {
      set({
        kind: permission === "denied" ? "denied" : "default",
        busy: false,
        boundWorkspaceId: null,
        error: "Notification permission was not granted.",
      });
      return { error: "Notification permission was not granted." };
    }
    const registration = await env.getRegistration();
    if (registration === null) {
      set({ kind: "error", busy: false, error: "Service worker is unavailable." });
      return { error: "Service worker is unavailable." };
    }
    let created = false;
    let subscription: PushSubscriptionLike;
    try {
      const expectedKey = urlBase64ToUint8Array(vapidKey);
      let existing = await registration.pushManager.getSubscription();
      if (existing !== null && !keyMatches(existing, expectedKey)) {
        await existing.unsubscribe();
        existing = null;
      }
      if (existing !== null) {
        subscription = existing;
      } else {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        });
        created = true;
      }
    } catch {
      set({ kind: "error", busy: false, error: "Could not create a push subscription." });
      return { error: "Could not create a push subscription." };
    }
    const json = subscription.toJSON();
    const endpoint = json?.endpoint;
    const p256dh = json?.keys?.p256dh;
    const auth = json?.keys?.auth;
    if (
      typeof endpoint !== "string" ||
      endpoint.length === 0 ||
      typeof p256dh !== "string" ||
      p256dh.length === 0 ||
      typeof auth !== "string" ||
      auth.length === 0
    ) {
      if (created) {
        await subscription.unsubscribe().catch(() => undefined);
      }
      set({ kind: "error", busy: false, error: "The browser returned an incomplete subscription." });
      return { error: "The browser returned an incomplete subscription." };
    }
    const { error } = await deps.client.from("push_subscriptions").upsert(
      {
        user_id: args.userId,
        workspace_id: args.workspaceId,
        endpoint,
        p256dh,
        auth,
        user_agent: env.userAgent,
      },
      { onConflict: "endpoint" },
    );
    if (error !== null) {
      if (created) {
        await subscription.unsubscribe().catch(() => undefined);
      }
      set({ kind: "error", busy: false, error: "Could not save this device for notifications." });
      return { error: "Could not save this device for notifications." };
    }
    lastBoundWorkspaceId = args.workspaceId;
    set({ kind: "subscribed", boundWorkspaceId: args.workspaceId, busy: false, error: null });
    return { error: null };
  }

  async function unsubscribeFromPush(): Promise<{ error: string | null }> {
    set({ busy: true, error: null });
    let firstError: string | null = null;
    let subscription: PushSubscriptionLike | null = null;
    try {
      const registration = await env.getRegistration();
      subscription =
        registration === null ? null : await registration.pushManager.getSubscription();
    } catch {
      firstError = "Could not reach the browser subscription.";
    }
    if (subscription !== null) {
      const endpoint = subscription.endpoint;
      // Delete the server row first, while the auth session is still
      // valid; then unsubscribe in the browser.
      if (deps.client !== null) {
        const { error } = await deps.client
          .from("push_subscriptions")
          .delete()
          .eq("endpoint", endpoint);
        if (error !== null && firstError === null) {
          firstError = "Could not remove this device on the server.";
        }
      }
      try {
        await subscription.unsubscribe();
      } catch {
        if (firstError === null) {
          firstError = "Could not unsubscribe in this browser.";
        }
      }
    }
    lastBoundWorkspaceId = null;
    const kind = baseKind();
    set({
      kind: kind === "subscribed" || kind === "error" ? "granted" : kind,
      boundWorkspaceId: null,
      busy: false,
      error: firstError,
    });
    return { error: firstError };
  }

  return {
    subscribeToPush,
    unsubscribeFromPush,
    async unsubscribeForSignOut(): Promise<void> {
      try {
        const timeout = createDeferred<never>();
        setTimeout(() => timeout.reject(new Error("unsubscribe timed out")), SIGN_OUT_TIMEOUT_MS);
        await Promise.race([unsubscribeFromPush(), timeout.promise]);
      } catch {
        // Sign-out proceeds regardless; a leftover row is cleaned up by
        // the sender on the next 404/410 from the push service.
      }
    },
    refresh,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
