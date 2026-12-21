import { describe, expect, it } from "vitest";
import {
  CREATE_WORKSPACE_GENERIC_ERROR,
  INVITE_CODE_GENERIC_ERROR,
  MINT_INVITE_GENERIC_ERROR,
  createSessionManager,
  type AuthClientLike,
  type SessionManager,
  type SupabaseLike,
} from "./session";

interface FakeUser {
  id: string;
  email: string;
  password: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
}

const OWNER: FakeUser = { id: "owner-1", email: "owner@example.test", password: "owner-pass" };
const OTHER: FakeUser = { id: "other-1", email: "other@example.test", password: "other-pass" };
const NO_ACCESS: FakeUser = {
  id: "none-1",
  email: "none@example.test",
  password: "none-pass",
};

type ProbeOutcome =
  | { data: unknown; error: { message: string } | null };

class FakeClient implements SupabaseLike {
  current: FakeUser | null = null;
  refreshFails = false;
  failGlobalSignOut = false;
  signOutScopes: string[] = [];
  signUpErrorMessage: string | null = null;
  signUpReturnsSession = false;
  private usersByEmail = new Map<string, FakeUser>();
  probeImpl: () => Promise<ProbeOutcome> = async () => this.defaultProbe();
  private listeners: ((event: string, session: never) => void)[] = [];
  private workspacesByEmail = new Map<string, unknown[]>();

  constructor(users: readonly FakeUser[]) {
    for (const user of users) {
      this.workspacesByEmail.set(user.email, []);
      this.usersByEmail.set(user.email, user);
    }
  }

  grant(email: string, rows: unknown[]): void {
    this.workspacesByEmail.set(email, rows);
  }

  private defaultProbe(): ProbeOutcome {
    if (this.current === null) {
      return { data: [], error: null };
    }
    return { data: this.workspacesByEmail.get(this.current.email) ?? [], error: null };
  }

  private sessionFor(user: FakeUser | null) {
    return user === null
      ? null
      : { user: { id: user.id, email: user.email }, access_token: `tok-${user.id}` };
  }

  private fire(event: string): void {
    const session = this.sessionFor(this.current) as never;
    for (const listener of [...this.listeners]) {
      listener(event, session);
    }
  }

  fireTokenRefreshed(): void {
    this.fire("TOKEN_REFRESHED");
  }

  expireSessionExternally(): void {
    this.current = null;
    this.fire("SIGNED_OUT");
  }

  auth: AuthClientLike = {
    getSession: async () => ({
      data: { session: this.sessionFor(this.current) },
      error: null,
    }),
    signInWithPassword: async ({ email, password }) => {
      const match = [...this.usersByEmail.values()].find(
        (candidate) => candidate.email === email && candidate.password === password,
      );
      if (match === undefined) {
        return {
          data: { session: null, user: null },
          error: { message: "Invalid login credentials" },
        };
      }
      this.current = match;
      this.fire("SIGNED_IN");
      return {
        data: {
          session: this.sessionFor(match),
          user: { id: match.id, email: match.email },
        },
        error: null,
      };
    },
    signUp: async ({ email, password }) => {
      if (this.signUpErrorMessage !== null) {
        return {
          data: { session: null, user: null },
          error: { message: this.signUpErrorMessage },
        };
      }
      let user = this.usersByEmail.get(email);
      if (user === undefined) {
        user = { id: `registered-${email}`, email, password };
        this.usersByEmail.set(email, user);
      }
      if (!this.signUpReturnsSession) {
        return {
          data: { session: null, user: { id: user.id, email: user.email } },
          error: null,
        };
      }
      this.current = user;
      this.fire("SIGNED_IN");
      return {
        data: {
          session: this.sessionFor(user),
          user: { id: user.id, email: user.email },
        },
        error: null,
      };
    },
    signOut: async (options?: { scope?: "global" | "local" | "others" }) => {
      const scope = options?.scope ?? "global";
      this.signOutScopes.push(scope);
      if (scope === "global" && this.failGlobalSignOut) {
        // Mirrors auth-js: a failed global logout keeps the persisted
        // session and fires no event.
        return { error: { message: "logout failed" } };
      }
      this.current = null;
      this.fire("SIGNED_OUT");
      return { error: null };
    },
    refreshSession: async () => {
      if (this.refreshFails || this.current === null) {
        return { data: { session: null }, error: { message: "Refresh token revoked" } };
      }
      this.fire("TOKEN_REFRESHED");
      return { data: { session: this.sessionFor(this.current) }, error: null };
    },
    onAuthStateChange: (callback) => {
      this.listeners.push(callback as (event: string, session: never) => void);
      return { data: { subscription: { unsubscribe: () => undefined } } };
    },
  };

  from(_table: string) {
    return {
      select: async (_columns: string) => this.probeImpl(),
    };
  }

  rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  rpcImpl: ((
    fn: string,
    args: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>) | null = null;

  async rpc(fn: string, args: Record<string, unknown>) {
    this.rpcCalls.push({ fn, args });
    if (this.rpcImpl !== null) {
      return this.rpcImpl(fn, args);
    }
    return { data: null, error: { message: "unexpected rpc" } };
  }
}

function setup(): { client: FakeClient; manager: SessionManager } {
  const client = new FakeClient([OWNER, OTHER, NO_ACCESS]);
  client.grant(OWNER.email, [{ id: "ws-a", display_name: "Alpha" }]);
  client.grant(OTHER.email, [{ id: "ws-b", display_name: "Beta" }]);
  const manager = createSessionManager(client);
  return { client, manager };
}

describe("session state machine", () => {
  it("starts signed-out with no session", async () => {
    const { manager } = setup();
    await manager.init();
    const snap = manager.getSnapshot();
    expect(snap.state).toEqual({ kind: "signed-out", error: null, notice: null });
    expect(snap.user).toBeNull();
    expect(snap.workspaces).toEqual([]);
  });

  it("restores a persisted session on init and probes membership", async () => {
    const { client, manager } = setup();
    client.current = OWNER;
    await manager.init();
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-in");
    expect(snap.user?.email).toBe(OWNER.email);
    expect(snap.workspaces).toEqual([{ id: "ws-a", displayName: "Alpha" }]);
  });

  it("signs in an authorized owner into signed-in with probed workspaces", async () => {
    const { manager } = setup();
    await manager.init();
    const epochBefore = manager.currentEpoch();
    const result = await manager.signIn(OWNER.email, OWNER.password);
    expect(result.error).toBeNull();
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-in");
    expect(snap.workspaces.map((w) => w.id)).toEqual(["ws-a"]);
    expect(snap.epoch).toBeGreaterThan(epochBefore);
    expect(manager.isCurrent(snap.epoch)).toBe(true);
  });

  it("wrong password returns an error and stays signed-out", async () => {
    const { manager } = setup();
    await manager.init();
    const result = await manager.signIn(OWNER.email, "wrong-password");
    expect(result.error).toBe("Invalid login credentials");
    const snap = manager.getSnapshot();
    expect(snap.state).toEqual({ kind: "signed-out", error: "Invalid login credentials", notice: null });
    expect(snap.user).toBeNull();
  });

  it("authorized-session user with zero memberships lands in unauthorized", async () => {
    const { manager } = setup();
    await manager.init();
    await manager.signIn(NO_ACCESS.email, NO_ACCESS.password);
    const snap = manager.getSnapshot();
    expect(snap.state).toEqual({
      kind: "unauthorized",
      user: { id: NO_ACCESS.id, email: NO_ACCESS.email },
      reason: "no-membership",
      error: null,
    });
    expect(snap.workspaces).toEqual([]);
  });

  it("probe failure is unauthorized with probe-error, not signed-in", async () => {
    const { client, manager } = setup();
    client.probeImpl = async () => ({ data: null, error: { message: "network down" } });
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("unauthorized");
    if (snap.state.kind === "unauthorized") {
      expect(snap.state.reason).toBe("probe-error");
      expect(snap.state.error).toBe("network down");
    }
    expect(snap.workspaces).toEqual([]);
  });

  it("sign-out clears identity, bumps epoch, and drops in-flight guarded work", async () => {
    const { manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const signedIn = manager.getSnapshot();
    expect(signedIn.state.kind).toBe("signed-in");

    const slow = deferred<string>();
    const guarded = manager.runGuarded(signedIn.epoch, () => slow.promise);
    await manager.signOut();
    slow.resolve("stale-workspace-data");

    await expect(guarded).resolves.toEqual({ status: "dropped" });
    const after = manager.getSnapshot();
    expect(after.state).toEqual({ kind: "signed-out", error: null, notice: null });
    expect(after.user).toBeNull();
    expect(after.workspaces).toEqual([]);
    expect(after.epoch).toBeGreaterThan(signedIn.epoch);
    expect(manager.isCurrent(signedIn.epoch)).toBe(false);
  });

  it("runGuarded returns the value when the epoch never changes", async () => {
    const { manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const result = await manager.runGuarded(manager.currentEpoch(), async () => "fresh");
    expect(result).toEqual({ status: "ok", value: "fresh" });
  });

  it("a slow probe resolving after sign-out never restores the prior identity", async () => {
    const { client, manager } = setup();
    const slowProbe = deferred<ProbeOutcome>();
    client.probeImpl = () => slowProbe.promise;
    await manager.init();

    const signingIn = manager.signIn(OWNER.email, OWNER.password);
    // Let the sign-in land and the probe start, then sign out mid-probe.
    await Promise.resolve();
    await Promise.resolve();
    await manager.signOut();
    slowProbe.resolve({ data: [{ id: "ws-a", display_name: "Alpha" }], error: null });
    await signingIn;

    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-out");
    expect(snap.user).toBeNull();
    expect(snap.workspaces).toEqual([]);
  });

  it("SIGNED_OUT event during a probe drops the late probe and advances the epoch", async () => {
    const { client, manager } = setup();
    const slowProbe = deferred<ProbeOutcome>();
    client.probeImpl = () => slowProbe.promise;
    await manager.init();

    const signingIn = manager.signIn(OWNER.email, OWNER.password);
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
    // Probe in flight: state is initializing and no user is applied yet.
    expect(manager.getSnapshot().state.kind).toBe("initializing");
    const epochDuringProbe = manager.currentEpoch();

    client.expireSessionExternally();
    const afterEvent = manager.getSnapshot();
    expect(afterEvent.state.kind).toBe("signed-out");
    expect(afterEvent.epoch).toBeGreaterThan(epochDuringProbe);

    slowProbe.resolve({ data: [{ id: "ws-a", display_name: "Alpha" }], error: null });
    await signingIn;

    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-out");
    expect(snap.user).toBeNull();
    expect(snap.workspaces).toEqual([]);
    expect(snap.epoch).toBe(afterEvent.epoch);
  });

  it("failed global sign-out falls back to local removal and cannot resurrect", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const signedInEpoch = manager.currentEpoch();

    client.failGlobalSignOut = true;
    await manager.signOut();

    expect(client.signOutScopes).toEqual(["global", "local"]);
    expect(client.current).toBeNull();
    let snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-out");
    expect(snap.user).toBeNull();
    expect(snap.epoch).toBeGreaterThan(signedInEpoch);

    // A later TOKEN_REFRESHED (no persisted session) must not restore.
    client.fireTokenRefreshed();
    await Promise.resolve();
    await Promise.resolve();
    expect(manager.getSnapshot().state.kind).toBe("signed-out");

    // Reload-equivalent: a fresh manager over the same storage stays out.
    const reloaded = createSessionManager(client);
    await reloaded.init();
    snap = reloaded.getSnapshot();
    expect(snap.state.kind).toBe("signed-out");
    expect(snap.user).toBeNull();
    expect(snap.workspaces).toEqual([]);
    reloaded.dispose();
    manager.dispose();
  });

  it("user switch bumps the epoch and replaces authorized workspaces", async () => {
    const { manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const firstEpoch = manager.currentEpoch();
    await manager.signIn(OTHER.email, OTHER.password);
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-in");
    expect(snap.user?.email).toBe(OTHER.email);
    expect(snap.workspaces.map((w) => w.id)).toEqual(["ws-b"]);
    expect(snap.epoch).toBeGreaterThan(firstEpoch);
    expect(manager.isCurrent(firstEpoch)).toBe(false);
  });

  it("token refresh for the same identity keeps epoch and workspaces", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const before = manager.getSnapshot();
    client.fireTokenRefreshed();
    await Promise.resolve();
    const result = await manager.refreshSession();
    expect(result.error).toBeNull();
    const after = manager.getSnapshot();
    expect(after.epoch).toBe(before.epoch);
    expect(after.state.kind).toBe("signed-in");
    expect(after.workspaces.map((w) => w.id)).toEqual(["ws-a"]);
  });

  it("refresh failure ends signed-out with no prior identity data", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const signedInEpoch = manager.currentEpoch();
    client.refreshFails = true;
    const result = await manager.refreshSession();
    expect(result.error).toBe("Refresh token revoked");
    const snap = manager.getSnapshot();
    expect(snap.state).toEqual({ kind: "signed-out", error: "Refresh token revoked", notice: null });
    expect(snap.user).toBeNull();
    expect(snap.workspaces).toEqual([]);
    expect(snap.epoch).toBeGreaterThan(signedInEpoch);
  });

  it("retryProbe recovers a probe-error once the probe succeeds", async () => {
    const { client, manager } = setup();
    client.probeImpl = async () => ({ data: null, error: { message: "network down" } });
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    expect(manager.getSnapshot().state.kind).toBe("unauthorized");

    client.probeImpl = async () => ({
      data: [{ id: "ws-a", display_name: "Alpha" }],
      error: null,
    });
    await manager.retryProbe();
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-in");
    expect(snap.workspaces.map((w) => w.id)).toEqual(["ws-a"]);
  });

  it("dispose invalidates the epoch and unsubscribes", async () => {
    const { manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    const epoch = manager.currentEpoch();
    manager.dispose();
    expect(manager.isCurrent(epoch)).toBe(false);
    await expect(manager.runGuarded(epoch, async () => 1)).resolves.toEqual({
      status: "dropped",
    });
  });
});

describe("access token changes", () => {
  it("emits the token on sign-in, de-duplicates repeats, and emits null on sign-out", async () => {
    const { client, manager } = setup();
    const tokens: (string | null)[] = [];
    manager.onAccessTokenChange((token) => {
      tokens.push(token);
    });
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    expect(tokens).toEqual(["tok-owner-1"]);
    client.fireTokenRefreshed();
    expect(tokens).toEqual(["tok-owner-1"]);
    await manager.signOut();
    expect(tokens).toEqual(["tok-owner-1", null]);
  });

  it("emits null when the session expires externally", async () => {
    const { client, manager } = setup();
    const tokens: (string | null)[] = [];
    manager.onAccessTokenChange((token) => {
      tokens.push(token);
    });
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    client.expireSessionExternally();
    expect(tokens).toEqual(["tok-owner-1", null]);
  });
});

describe("probe failure racing link loss", () => {
  it("does not demote a signed-in session when an in-flight probe fails after the link drops", async () => {
    const client = new FakeClient([OWNER]);
    client.grant(OWNER.email, [{ id: "ws-a", display_name: "Alpha" }]);
    let online = true;
    const manager = createSessionManager(client, { isOnline: () => online });
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    expect(manager.getSnapshot().state.kind).toBe("signed-in");

    // Probe starts while online, link drops, then the probe fails.
    const gate = deferred<ProbeOutcome>();
    client.probeImpl = () => gate.promise;
    const retry = manager.retryProbe();
    online = false;
    gate.resolve({ data: [], error: { message: "Failed to fetch" } });
    await retry;
    const retained = manager.getSnapshot();
    expect(retained.state.kind).toBe("signed-in");
    expect(retained.workspaces.map((w) => w.id)).toEqual(["ws-a"]);

    // Link returns: the next trigger re-probes normally, and an online
    // probe failure still demotes to unauthorized/probe-error.
    online = true;
    client.probeImpl = async () => ({ data: [], error: { message: "Failed to fetch" } });
    await manager.retryProbe();
    const demoted = manager.getSnapshot();
    expect(demoted.state.kind).toBe("unauthorized");
    if (demoted.state.kind === "unauthorized") {
      expect(demoted.state.reason).toBe("probe-error");
    }
  });
});

describe("sign-up", () => {
  it("with an instant session it proceeds into the signed-in flow like sign-in", async () => {
    const { client, manager } = setup();
    client.grant("new@example.test", [{ id: "ws-new", display_name: "New" }]);
    client.signUpReturnsSession = true;
    await manager.init();
    const result = await manager.signUp("new@example.test", "new-password-value");
    expect(result).toEqual({ status: "signed-in" });
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-in");
    expect(snap.user?.email).toBe("new@example.test");
    expect(snap.workspaces).toEqual([{ id: "ws-new", displayName: "New" }]);
  });

  it("with an instant session but no membership it lands in no-workspace access", async () => {
    const { client, manager } = setup();
    client.signUpReturnsSession = true;
    await manager.init();
    const result = await manager.signUp("stranger@example.test", "new-password-value");
    expect(result).toEqual({ status: "signed-in" });
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("unauthorized");
    if (snap.state.kind === "unauthorized") {
      expect(snap.state.reason).toBe("no-membership");
    }
  });

  it("without a session it stays signed-out with a confirmation notice, then can sign in", async () => {
    const { client, manager } = setup();
    client.grant("pending@example.test", [{ id: "ws-pending", display_name: "Pending" }]);
    await manager.init();
    const result = await manager.signUp("pending@example.test", "new-password-value");
    expect(result.status).toBe("confirmation-pending");
    if (result.status === "confirmation-pending") {
      expect(result.notice).toContain("confirmation link");
    }
    const snap = manager.getSnapshot();
    expect(snap.state).toEqual({
      kind: "signed-out",
      error: null,
      notice: expect.stringContaining("confirmation link"),
    });
    expect(snap.user).toBeNull();

    // Once the account is confirmed out-of-band, ordinary sign-in works.
    const signedIn = await manager.signIn("pending@example.test", "new-password-value");
    expect(signedIn.error).toBeNull();
    expect(manager.getSnapshot().state.kind).toBe("signed-in");
  });

  it("a server error stays signed-out with the server message and no notice", async () => {
    const { client, manager } = setup();
    client.signUpErrorMessage = "Password should be at least 6 characters";
    await manager.init();
    const result = await manager.signUp("new@example.test", "short");
    expect(result).toEqual({
      status: "error",
      error: "Password should be at least 6 characters",
    });
    expect(manager.getSnapshot().state).toEqual({
      kind: "signed-out",
      error: "Password should be at least 6 characters",
      notice: null,
    });
  });

  it("a registration-disabled refusal is restated honestly", async () => {
    const { client, manager } = setup();
    client.signUpErrorMessage = "Signups not allowed for this instance";
    await manager.init();
    const result = await manager.signUp("new@example.test", "new-password-value");
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("Registration is currently disabled");
    }
  });
});

describe("self-service membership (join / create / mint)", () => {
  const JOINED_ROW = { id: "ws-joined", display_name: "Joined" };

  it("join success calls the RPC once, re-probes, and lands signed-in in the picker", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(NO_ACCESS.email, NO_ACCESS.password);
    expect(manager.getSnapshot().state.kind).toBe("unauthorized");
    client.rpcImpl = async () => {
      client.grant(NO_ACCESS.email, [JOINED_ROW]);
      return { data: "ws-joined", error: null };
    };

    const result = await manager.joinWorkspaceWithCode("  TC-AAAA-BBBB-CCCC-DDDD  ");

    expect(client.rpcCalls).toEqual([
      { fn: "join_workspace_with_code", args: { p_code: "TC-AAAA-BBBB-CCCC-DDDD" } },
    ]);
    expect(result).toEqual({ status: "joined", workspaceId: "ws-joined" });
    const snap = manager.getSnapshot();
    expect(snap.state.kind).toBe("signed-in");
    expect(snap.workspaces).toEqual([{ id: "ws-joined", displayName: "Joined" }]);
  });

  it("join RPC failure returns only the generic error and stays unauthorized", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(NO_ACCESS.email, NO_ACCESS.password);
    client.rpcImpl = async () => ({
      data: null,
      error: { message: "invalid invite code" },
    });

    const result = await manager.joinWorkspaceWithCode("TC-WRONG-WRONG-WRONG");

    expect(result).toEqual({ status: "error", error: INVITE_CODE_GENERIC_ERROR });
    expect(INVITE_CODE_GENERIC_ERROR).toBe("Mã mời không hợp lệ hoặc đã hết hạn");
    if (result.status === "error") {
      expect(result.error).not.toContain("invalid invite code");
    }
    expect(manager.getSnapshot().state).toMatchObject({
      kind: "unauthorized",
      reason: "no-membership",
    });
    expect(manager.getSnapshot().workspaces).toEqual([]);
  });

  it("join treats a malformed RPC success as the generic error", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(NO_ACCESS.email, NO_ACCESS.password);
    client.rpcImpl = async () => ({ data: null, error: null });

    const result = await manager.joinWorkspaceWithCode("TC-AAAA-BBBB-CCCC-DDDD");

    expect(result).toEqual({ status: "error", error: INVITE_CODE_GENERIC_ERROR });
    expect(manager.getSnapshot().state.kind).toBe("unauthorized");
  });

  it("join/create/mint refuse signed-out callers without any RPC", async () => {
    const { client, manager } = setup();
    await manager.init();
    expect(manager.getSnapshot().state.kind).toBe("signed-out");

    await expect(manager.joinWorkspaceWithCode("TC-AAAA-BBBB-CCCC-DDDD")).resolves.toEqual({
      status: "error",
      error: INVITE_CODE_GENERIC_ERROR,
    });
    await expect(manager.createWorkspace("Mine")).resolves.toEqual({
      status: "error",
      error: CREATE_WORKSPACE_GENERIC_ERROR,
    });
    await expect(manager.mintWorkspaceInvite("ws-a")).resolves.toEqual({
      status: "error",
      error: MINT_INVITE_GENERIC_ERROR,
    });
    expect(client.rpcCalls).toEqual([]);
  });

  it("join with a blank code refuses without any RPC", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(NO_ACCESS.email, NO_ACCESS.password);

    const result = await manager.joinWorkspaceWithCode("   ");

    expect(result).toEqual({ status: "error", error: INVITE_CODE_GENERIC_ERROR });
    expect(client.rpcCalls).toEqual([]);
  });

  it("create success calls the RPC, re-probes, and lands signed-in as a member", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(NO_ACCESS.email, NO_ACCESS.password);
    client.rpcImpl = async () => {
      client.grant(NO_ACCESS.email, [{ id: "mine-abc123", display_name: "Mine" }]);
      return { data: "mine-abc123", error: null };
    };

    const result = await manager.createWorkspace("  Mine  ");

    expect(client.rpcCalls).toEqual([
      { fn: "create_workspace", args: { p_name: "Mine" } },
    ]);
    expect(result).toEqual({ status: "created", workspaceId: "mine-abc123" });
    expect(manager.getSnapshot().state.kind).toBe("signed-in");
    expect(manager.getSnapshot().workspaces).toEqual([
      { id: "mine-abc123", displayName: "Mine" },
    ]);
  });

  it("create with a blank name refuses locally; an RPC failure is generic", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(NO_ACCESS.email, NO_ACCESS.password);

    await expect(manager.createWorkspace("   ")).resolves.toEqual({
      status: "error",
      error: "Enter a workspace name.",
    });
    expect(client.rpcCalls).toEqual([]);

    client.rpcImpl = async () => ({
      data: null,
      error: { message: "could not create workspace" },
    });
    await expect(manager.createWorkspace("Mine")).resolves.toEqual({
      status: "error",
      error: CREATE_WORKSPACE_GENERIC_ERROR,
    });
    expect(manager.getSnapshot().state.kind).toBe("unauthorized");
  });

  it("mint success returns the code once for the selected workspace", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    expect(manager.getSnapshot().state.kind).toBe("signed-in");
    client.rpcImpl = async () => ({ data: "TC-MINT-ED00-1234-5678", error: null });

    const result = await manager.mintWorkspaceInvite("ws-a");

    expect(client.rpcCalls).toEqual([
      { fn: "mint_workspace_invite", args: { p_workspace_id: "ws-a" } },
    ]);
    expect(result).toEqual({ status: "minted", code: "TC-MINT-ED00-1234-5678" });
  });

  it("mint RPC failure (non-member) returns only the generic error", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signIn(OWNER.email, OWNER.password);
    client.rpcImpl = async () => ({
      data: null,
      error: { message: "operation not permitted for this workspace" },
    });

    const result = await manager.mintWorkspaceInvite("ws-b");

    expect(result).toEqual({ status: "error", error: MINT_INVITE_GENERIC_ERROR });
    if (result.status === "error") {
      expect(result.error).not.toContain("operation not permitted");
    }
  });
});

describe("config-missing manager", () => {
  it("reports config-missing and refuses sign-in without a client", async () => {
    const manager = createSessionManager(null);
    await manager.init();
    expect(manager.getSnapshot().state).toEqual({ kind: "config-missing" });
    await expect(manager.signIn(OWNER.email, OWNER.password)).resolves.toEqual({
      error: "Sign-in is not configured.",
    });
    await expect(manager.signUp(OWNER.email, OWNER.password)).resolves.toEqual({
      status: "error",
      error: "Sign-up is not configured.",
    });
    await expect(manager.joinWorkspaceWithCode("TC-AAAA-BBBB-CCCC-DDDD")).resolves.toEqual({
      status: "error",
      error: INVITE_CODE_GENERIC_ERROR,
    });
    await expect(manager.createWorkspace("Mine")).resolves.toEqual({
      status: "error",
      error: CREATE_WORKSPACE_GENERIC_ERROR,
    });
    await expect(manager.mintWorkspaceInvite("ws-a")).resolves.toEqual({
      status: "error",
      error: MINT_INVITE_GENERIC_ERROR,
    });
  });
});
