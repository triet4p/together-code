import { describe, expect, it, vi } from "vitest";
import {
  createDeferred,
  createPushManager,
  refreshPushOnWorkspaceSelection,
  urlBase64ToUint8Array,
  type PushDataClientLike,
  type PushEnvLike,
  type PushRegistrationLike,
  type PushSubscriptionLike,
  type PushSubscriptionRow,
} from "./push";
import { pushCardView } from "./push-view";
import {
  createSessionManager,
  type AuthClientLike,
  type SupabaseLike,
} from "./session";

const VAPID_PUBLIC = "BNe9QOwZkEFaO5_Hqlkifl1eLgIaOzzE87MNM8nQ5guKQGVonK1v-odRzSDQGnBxSzct6MRObawqV6nFQGESPew";
const ENDPOINT = "https://push.example.test/secret-endpoint-value";

class FakeSubscription implements PushSubscriptionLike {
  endpoint = ENDPOINT;
  options = { applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC).buffer };
  unsubscribed = false;
  constructor(private order?: string[]) {}
  async unsubscribe(): Promise<boolean> {
    this.unsubscribed = true;
    this.order?.push("browser-unsubscribe");
    return true;
  }
  toJSON() {
    return { endpoint: ENDPOINT, keys: { p256dh: "p256dh-value", auth: "auth-value" } };
  }
}

class FakeRegistration implements PushRegistrationLike {
  subscription: PushSubscriptionLike | null = null;
  subscribeOptions: unknown[] = [];
  pushManager = {
    getSubscription: async () => this.subscription,
    subscribe: async (options: {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array<ArrayBuffer>;
    }) => {
      this.subscribeOptions.push(options);
      this.subscription = new FakeSubscription(this.order);
      return this.subscription;
    },
  };
  constructor(private order?: string[]) {}
}

class FakePushClient implements PushDataClientLike {
  upserts: { row: PushSubscriptionRow; options: { onConflict: string } }[] = [];
  deletes: { column: string; value: string }[] = [];
  selectResult: unknown = [];
  upsertError: { message: string } | null = null;
  deleteError: { message: string } | null = null;
  constructor(private order?: string[]) {}
  from(_table: string) {
    return {
      upsert: async (row: PushSubscriptionRow, options: { onConflict: string }) => {
        this.upserts.push({ row, options });
        return { data: null, error: this.upsertError };
      },
      delete: () => ({
        eq: async (column: string, value: string) => {
          this.deletes.push({ column, value });
          this.order?.push("row-delete");
          return { data: null, error: this.deleteError };
        },
      }),
      select: () => ({
        eq: async (_column: string, _value: string) => ({
          data: this.selectResult,
          error: null,
        }),
      }),
    };
  }
}

function fakeEnv(overrides: {
  supported?: boolean;
  permission?: string;
  requestResult?: string;
  registration?: FakeRegistration;
}): PushEnvLike {
  let permission = overrides.permission ?? "default";
  return {
    supported: overrides.supported ?? true,
    permission: () => permission,
    requestPermission: async () => {
      permission = overrides.requestResult ?? permission;
      return permission;
    },
    getRegistration: async () => overrides.registration ?? null,
    userAgent: "test-agent",
  };
}

describe("createDeferred", () => {
  it("works where Promise.withResolvers is undefined (Safari < 17.4)", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Promise, "withResolvers");
    Object.defineProperty(Promise, "withResolvers", { value: undefined, configurable: true });
    try {
      const resolved = createDeferred<number>();
      resolved.resolve(42);
      await expect(resolved.promise).resolves.toBe(42);
      const rejected = createDeferred<number>();
      const expectation = expect(rejected.promise).rejects.toThrow("nope");
      rejected.reject(new Error("nope"));
      await expectation;
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(Promise, "withResolvers", descriptor);
      }
    }
  });
});

describe("workspace selection refresh wiring", () => {
  it("refreshes push state when a selection appears or changes, not when cleared", () => {
    const holder: { listener: ((selection: { id: string } | null) => void) | null } = {
      listener: null,
    };
    const refresh = vi.fn(async () => ({}));
    refreshPushOnWorkspaceSelection(
      (next) => {
        holder.listener = next;
      },
      { refresh },
    );
    holder.listener?.(null);
    expect(refresh).not.toHaveBeenCalled();
    holder.listener?.({ id: "ws-a" });
    expect(refresh).toHaveBeenCalledTimes(1);
    holder.listener?.({ id: "ws-b" });
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("push manager states", () => {
  it("reports unsupported honestly and never subscribes", async () => {
    const env = fakeEnv({ supported: false });
    const manager = createPushManager({ client: new FakePushClient(), vapidPublicKey: VAPID_PUBLIC, env });
    expect(manager.getSnapshot().kind).toBe("unsupported");
    const result = await manager.subscribeToPush({ workspaceId: "ws-a", userId: "user-1" });
    expect(result.error).toContain("does not support");
  });

  it("reports unconfigured when the VAPID public key is unset or blank", async () => {
    for (const vapidPublicKey of [null, "  "]) {
      const manager = createPushManager({
        client: new FakePushClient(),
        vapidPublicKey,
        env: fakeEnv({}),
      });
      expect(manager.getSnapshot().kind).toBe("unconfigured");
      const result = await manager.subscribeToPush({ workspaceId: "ws-a", userId: "user-1" });
      expect(result.error).toContain("not configured");
    }
  });

  it("reports denied and does not create a subscription when permission is refused", async () => {
    const registration = new FakeRegistration();
    const client = new FakePushClient();
    const manager = createPushManager({
      client,
      vapidPublicKey: VAPID_PUBLIC,
      env: fakeEnv({ permission: "default", requestResult: "denied", registration }),
    });
    const result = await manager.subscribeToPush({ workspaceId: "ws-a", userId: "user-1" });
    expect(result.error).toContain("not granted");
    expect(manager.getSnapshot().kind).toBe("denied");
    expect(registration.subscribeOptions).toHaveLength(0);
    expect(client.upserts).toHaveLength(0);
  });
});

describe("push subscribe", () => {
  it("subscribes with the VAPID key and upserts the row bound to user and workspace", async () => {
    const registration = new FakeRegistration();
    const client = new FakePushClient();
    const manager = createPushManager({
      client,
      vapidPublicKey: VAPID_PUBLIC,
      env: fakeEnv({ permission: "default", requestResult: "granted", registration }),
    });
    const result = await manager.subscribeToPush({ workspaceId: "ws-a", userId: "user-1" });
    expect(result.error).toBeNull();
    expect(registration.subscribeOptions).toHaveLength(1);
    const options = registration.subscribeOptions[0] as {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array<ArrayBuffer>;
    };
    expect(options.userVisibleOnly).toBe(true);
    expect(options.applicationServerKey).toEqual(urlBase64ToUint8Array(VAPID_PUBLIC));
    expect(client.upserts).toEqual([
      {
        row: {
          user_id: "user-1",
          workspace_id: "ws-a",
          endpoint: ENDPOINT,
          p256dh: "p256dh-value",
          auth: "auth-value",
          user_agent: "test-agent",
        },
        options: { onConflict: "endpoint" },
      },
    ]);
    const snapshot = manager.getSnapshot();
    expect(snapshot.kind).toBe("subscribed");
    expect(snapshot.boundWorkspaceId).toBe("ws-a");
    // Subscription secrets never reach snapshots (rendered or logged).
    expect(JSON.stringify(snapshot)).not.toContain(ENDPOINT);
    expect(JSON.stringify(snapshot)).not.toContain("p256dh-value");
  });

  it("reverts a newly created browser subscription when the row upsert fails", async () => {
    const registration = new FakeRegistration();
    const client = new FakePushClient();
    client.upsertError = { message: "insert failed" };
    const manager = createPushManager({
      client,
      vapidPublicKey: VAPID_PUBLIC,
      env: fakeEnv({ permission: "default", requestResult: "granted", registration }),
    });
    const result = await manager.subscribeToPush({ workspaceId: "ws-a", userId: "user-1" });
    expect(result.error).toContain("Could not save");
    expect((registration.subscription as FakeSubscription).unsubscribed).toBe(true);
    expect(manager.getSnapshot().kind).toBe("error");
  });
});

describe("push unsubscribe", () => {
  it("deletes the server row by endpoint and unsubscribes in the browser", async () => {
    const order: string[] = [];
    const registration = new FakeRegistration(order);
    registration.subscription = new FakeSubscription(order);
    const client = new FakePushClient(order);
    const manager = createPushManager({
      client,
      vapidPublicKey: VAPID_PUBLIC,
      env: fakeEnv({ permission: "granted", registration }),
    });
    const result = await manager.unsubscribeFromPush();
    expect(result.error).toBeNull();
    expect(client.deletes).toEqual([{ column: "endpoint", value: ENDPOINT }]);
    expect(order).toEqual(["row-delete", "browser-unsubscribe"]);
    expect(manager.getSnapshot().boundWorkspaceId).toBeNull();
    expect(manager.getSnapshot().kind).not.toBe("subscribed");
  });

  it("still unsubscribes in the browser when the row delete fails", async () => {
    const registration = new FakeRegistration();
    const subscription = new FakeSubscription();
    registration.subscription = subscription;
    const client = new FakePushClient();
    client.deleteError = { message: "delete failed" };
    const manager = createPushManager({
      client,
      vapidPublicKey: VAPID_PUBLIC,
      env: fakeEnv({ permission: "granted", registration }),
    });
    const result = await manager.unsubscribeFromPush();
    expect(result.error).toContain("on the server");
    expect(subscription.unsubscribed).toBe(true);
  });

  it("refresh reports the bound workspace from the existing row", async () => {
    const registration = new FakeRegistration();
    registration.subscription = new FakeSubscription();
    const client = new FakePushClient();
    client.selectResult = [{ workspace_id: "ws-b" }];
    const manager = createPushManager({
      client,
      vapidPublicKey: VAPID_PUBLIC,
      env: fakeEnv({ permission: "granted", registration }),
    });
    const snapshot = await manager.refresh();
    expect(snapshot.kind).toBe("subscribed");
    expect(snapshot.boundWorkspaceId).toBe("ws-b");
  });
});

describe("push opt-in card", () => {
  const selection = { id: "ws-a", label: "Alpha" };
  const handlers = { onEnablePush: vi.fn(), onDisablePush: vi.fn() };
  const snap = (kind: string, boundWorkspaceId: string | null = null, busy = false) => ({
    kind: kind as never,
    boundWorkspaceId,
    busy,
    error: null,
  });

  it("is hidden when unconfigured", () => {
    expect(pushCardView(snap("unconfigured"), selection, handlers)).toBeNull();
  });

  it("explains unsupported and denied browsers with the in-app fallback and no enable button", () => {
    const unsupported = pushCardView(snap("unsupported"), selection, handlers);
    expect(unsupported?.textContent).toContain("does not support Web Push");
    expect(unsupported?.querySelector("button")).toBeNull();
    const denied = pushCardView(snap("denied"), selection, handlers);
    expect(denied?.textContent).toContain("blocked");
    expect(denied?.textContent).toContain("whenever you open the app");
    expect(denied?.querySelector("button")).toBeNull();
  });

  it("enables from the card in the default state and disables when subscribed here", () => {
    const enable = pushCardView(snap("default"), selection, handlers);
    const enableButton = enable?.querySelector<HTMLButtonElement>("button.push-enable-button");
    expect(enableButton?.textContent).toContain("Enable notifications");
    enableButton?.click();
    expect(handlers.onEnablePush).toHaveBeenCalled();

    const disable = pushCardView(snap("subscribed", "ws-a"), selection, handlers);
    expect(disable?.textContent).toContain("bound to Alpha");
    const disableButton = disable?.querySelector<HTMLButtonElement>("button.push-disable-button");
    disableButton?.click();
    expect(handlers.onDisablePush).toHaveBeenCalled();
  });

  it("offers rebinding when subscribed to another workspace, and disables buttons while busy", () => {
    const other = pushCardView(snap("subscribed", "ws-b"), selection, handlers);
    expect(other?.textContent).toContain("another workspace");
    expect(other?.querySelector("button.push-enable-button")).not.toBeNull();
    const busy = pushCardView(snap("default", null, true), selection, handlers);
    expect(busy?.querySelector<HTMLButtonElement>("button")?.disabled).toBe(true);
  });
});

describe("sign-out ordering", () => {
  function sessionFake(order: string[]): SupabaseLike {
    const user = { id: "user-1", email: "owner@example.test" };
    const auth: AuthClientLike = {
      getSession: async () => ({ data: { session: null }, error: null }),
      signInWithPassword: async () => ({
        data: { session: { user, access_token: "tok" }, user },
        error: null,
      }),
      signUp: async () => ({
        data: { session: null, user: null },
        error: { message: "Sign-up is not available in this fake." },
      }),
      resend: async () => ({ error: { message: "Resend is not available in this fake." } }),
      signOut: async () => {
        order.push("auth-signout");
        return { error: null };
      },
      refreshSession: async () => ({ data: { session: null }, error: null }),
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: () => undefined } },
      }),
    };
    return {
      auth,
      from: () => ({
        select: async () => ({
          data: [{ id: "ws-a", display_name: "Alpha" }],
          error: null,
        }),
      }),
    };
  }

  it("unsubscribes (row delete, then browser) before the auth sign-out call", async () => {
    const order: string[] = [];
    const registration = new FakeRegistration(order);
    registration.subscription = new FakeSubscription(order);
    const push = createPushManager({
      client: new FakePushClient(order),
      vapidPublicKey: VAPID_PUBLIC,
      env: fakeEnv({ permission: "granted", registration }),
    });
    const manager = createSessionManager(sessionFake(order), {
      beforeSignOut: () => push.unsubscribeForSignOut(),
    });
    await manager.init();
    await manager.signIn("owner@example.test", "pw");
    expect(manager.getSnapshot().state.kind).toBe("signed-in");
    await manager.signOut();
    expect(order).toEqual(["row-delete", "browser-unsubscribe", "auth-signout"]);
    expect(manager.getSnapshot().state.kind).toBe("signed-out");
  });

  it("signs out after the 5s unsubscribe timeout instead of hanging on a stuck unsubscribe", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const registration = new FakeRegistration(order);
      registration.subscription = {
        endpoint: ENDPOINT,
        toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: "p", auth: "a" } }),
        unsubscribe: () => new Promise<boolean>(() => undefined),
      };
      const push = createPushManager({
        client: new FakePushClient(order),
        vapidPublicKey: VAPID_PUBLIC,
        env: fakeEnv({ permission: "granted", registration }),
      });
      const manager = createSessionManager(sessionFake(order), {
        beforeSignOut: () => push.unsubscribeForSignOut(),
      });
      await manager.init();
      await manager.signIn("owner@example.test", "pw");
      const signOutPromise = manager.signOut();
      await vi.advanceTimersByTimeAsync(5000);
      await signOutPromise;
      expect(order).toContain("auth-signout");
      expect(manager.getSnapshot().state.kind).toBe("signed-out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("still signs out when the pre-sign-out hook throws", async () => {
    const order: string[] = [];
    const manager = createSessionManager(sessionFake(order), {
      beforeSignOut: async () => {
        throw new Error("unsubscribe exploded");
      },
    });
    await manager.init();
    await manager.signIn("owner@example.test", "pw");
    await manager.signOut();
    expect(order).toEqual(["auth-signout"]);
    expect(manager.getSnapshot().state.kind).toBe("signed-out");
  });
});
