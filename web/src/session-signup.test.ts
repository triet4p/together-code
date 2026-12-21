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
  signUpCalls: {
    email: string;
    options?: { emailRedirectTo?: string };
  }[] = [];
  resendCalls: {
    type: string;
    email: string;
    options?: { emailRedirectTo?: string };
  }[] = [];
  resendErrorMessage: string | null = null;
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
    signUp: async ({ email, password, options }) => {
      this.signUpCalls.push({ email, options });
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
    resend: async ({ type, email, options }) => {
      this.resendCalls.push({ type, email, options });
      if (this.resendErrorMessage !== null) {
        return { error: { message: this.resendErrorMessage } };
      }
      return { error: null };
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
  const manager = createSessionManager(client, {
    emailRedirectOrigin: () => "https://app.example.test",
  });
  return { client, manager };
}

describe("sign-up confirmation redirect and resend", () => {
  it("passes the serving origin as emailRedirectTo on sign-up", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signUp("new@example.test", "new-password-value");
    expect(client.signUpCalls).toEqual([
      { email: "new@example.test", options: { emailRedirectTo: "https://app.example.test/" } },
    ]);
  });

  it("omits emailRedirectTo when no origin is available", async () => {
    const client = new FakeClient([OWNER]);
    const manager = createSessionManager(client, {
      emailRedirectOrigin: () => undefined,
    });
    await manager.init();
    await manager.signUp("new@example.test", "new-password-value");
    expect(client.signUpCalls).toEqual([{ email: "new@example.test", options: undefined }]);
  });

  it("resend requests a signup confirmation for the attempted email at the same origin", async () => {
    const { client, manager } = setup();
    await manager.init();
    await manager.signUp("pending@example.test", "new-password-value");
    const result = await manager.resendConfirmation("pending@example.test");
    expect(result).toEqual({ status: "sent" });
    expect(client.resendCalls).toEqual([
      {
        type: "signup",
        email: "pending@example.test",
        options: { emailRedirectTo: "https://app.example.test/" },
      },
    ]);
    // Resend never touches session state.
    expect(manager.getSnapshot().state.kind).toBe("signed-out");
  });

  it("a rate-limit refusal on resend surfaces as one generic wait message", async () => {
    const { client, manager } = setup();
    client.resendErrorMessage =
      "For security purposes, you can only request this once every 60 seconds";
    await manager.init();
    const result = await manager.resendConfirmation("pending@example.test");
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("wait a moment");
      expect(result.error).not.toContain("60 seconds");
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
    await expect(manager.resendConfirmation(OWNER.email)).resolves.toEqual({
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
