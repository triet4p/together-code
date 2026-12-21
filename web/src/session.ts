// Owner session state machine over a Supabase-like client.
//
// States are explicit; protected content may render only in `signed-in`.
// Authorization is proven server-side by RLS: after sign-in the manager
// probes `workspaces` (id, display_name) through the owner_read policy.
// Zero rows means the authenticated account has no workspace membership and
// lands in `unauthorized` — there is no anonymous or daemon fallback.
//
// Epoch guard: `epoch` increments on every identity change (sign-in of a
// new user, user switch, sign-out, refresh failure). Async callers capture
// `currentEpoch()` before work and use `isCurrent(epoch)` / `runGuarded()`
// so a response produced for a previous identity can never be applied to
// the current one.

import { currentOrigin } from "./supabase-client";

export interface WorkspaceRef {
  id: string;
  displayName: string | null;
}

export interface SessionUserRef {
  id: string;
  email: string | null;
}

export type UnauthorizedReason = "no-membership" | "probe-error";

/**
 * Outcome of a self-registration attempt, mirroring what Supabase Auth
 * actually returns: a session (instant confirmation on), no session and
 * no error (the account was created but an email confirmation link must
 * be followed first — this also covers Supabase's obfuscated success for
 * an already-registered email when confirmation is required), or an
 * error copied from the server response.
 */
export type SignUpResult =
  | { status: "signed-in" }
  | { status: "confirmation-pending"; notice: string }
  | { status: "error"; error: string };

export type ResendConfirmationResult =
  | { status: "sent" }
  | { status: "error"; error: string };

function resendErrorMessage(message: string): string {
  // Rate-limit refusals surface as one generic wait message: the exact
  // server throttle wording (window length, quota) is not user copy.
  if (/rate limit|once every|security purposes|too many/i.test(message)) {
    return "Please wait a moment before requesting another confirmation email.";
  }
  return message;
}

const SIGN_UP_CONFIRMATION_NOTICE =
  "Account created. Check your email for a confirmation link, then sign in.";

/**
 * Outcomes for the self-service membership paths. Every invite failure
 * (unknown, used, expired, malformed, unreachable) collapses to the one
 * generic message below: the response must never reveal which case
 * occurred, so server error text is never passed through here.
 */
export type JoinWorkspaceResult =
  | { status: "joined"; workspaceId: string }
  | { status: "error"; error: string };

export type CreateWorkspaceResult =
  | { status: "created"; workspaceId: string }
  | { status: "error"; error: string };

export type MintInviteResult =
  | { status: "minted"; code: string }
  | { status: "error"; error: string };

export const INVITE_CODE_GENERIC_ERROR = "Mã mời không hợp lệ hoặc đã hết hạn";
export const CREATE_WORKSPACE_GENERIC_ERROR =
  "Could not create the workspace. Please try again.";
export const MINT_INVITE_GENERIC_ERROR =
  "Could not create an invite code. Only a workspace member can invite others.";

function signUpErrorMessage(message: string): string {
  // The one server refusal worth restating in product copy: sign-up has
  // been turned off on the project after this build was deployed. Every
  // other message passes through exactly as Supabase returned it.
  if (/signups? not allowed|registration[^.]*disabled|signup[^.]*disabled/i.test(message)) {
    return "Registration is currently disabled. Sign in with an existing account, or ask an administrator.";
  }
  return message;
}

export type SessionState =
  | { kind: "initializing" }
  | { kind: "config-missing" }
  | { kind: "signed-out"; error: string | null; notice: string | null }
  | {
      kind: "signed-in";
      user: SessionUserRef;
      workspaces: readonly WorkspaceRef[];
    }
  | {
      kind: "unauthorized";
      user: SessionUserRef;
      reason: UnauthorizedReason;
      error: string | null;
    };

export interface SessionSnapshot {
  state: SessionState;
  epoch: number;
  user: SessionUserRef | null;
  workspaces: readonly WorkspaceRef[];
}

export type GuardedResult<T> =
  | { status: "ok"; value: T }
  | { status: "dropped" };

interface SessionLike {
  user: { id: string; email?: string | null } | null;
  access_token?: string;
}

interface AuthErrorLike {
  message: string;
}

export interface AuthClientLike {
  getSession(): Promise<{ data: { session: SessionLike | null }; error: AuthErrorLike | null }>;
  signInWithPassword(args: {
    email: string;
    password: string;
  }): Promise<{
    data: {
      session: SessionLike | null;
      user: { id: string; email?: string | null } | null;
    };
    error: AuthErrorLike | null;
  }>;
  signUp(args: {
    email: string;
    password: string;
    options?: { emailRedirectTo?: string };
  }): Promise<{
    data: {
      session: SessionLike | null;
      user: { id: string; email?: string | null } | null;
    };
    error: AuthErrorLike | null;
  }>;
  resend(args: {
    type: "signup";
    email: string;
    options?: { emailRedirectTo?: string };
  }): Promise<{ error: AuthErrorLike | null }>;
  signOut(options?: {
    scope?: "global" | "local" | "others";
  }): Promise<{ error: AuthErrorLike | null }>;
  refreshSession(): Promise<{
    data: { session: SessionLike | null };
    error: AuthErrorLike | null;
  }>;
  onAuthStateChange(
    callback: (event: string, session: SessionLike | null) => void,
  ): { data: { subscription: { unsubscribe(): void } } };
}

export interface WorkspaceQueryLike {
  select(
    columns: string,
  ): PromiseLike<{ data: unknown; error: AuthErrorLike | null }>;
}

export interface DataClientLike {
  from(table: string): WorkspaceQueryLike;
}

export interface SupabaseLike {
  auth: AuthClientLike;
  from(table: string): WorkspaceQueryLike;
  /**
   * SECURITY DEFINER membership RPCs (join/create/mint). Optional so
   * partial test doubles stay valid; the real browser client always
   * provides it, and the manager refuses honestly when it is absent.
   */
  rpc?(
    fn: string,
    args: Record<string, unknown>,
  ): Promise<{ data: unknown; error: AuthErrorLike | null }>;
}

export interface SessionManager {
  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void;
  /**
   * Observe access-token changes (sign-in, token refresh, sign-out) with
   * the new token or null. Consecutive repeats of the same token are
   * de-duplicated. Realtime authorization consumes this hook.
   */
  onAccessTokenChange(listener: (token: string | null) => void): () => void;
  getSnapshot(): SessionSnapshot;
  init(): Promise<void>;
  signIn(email: string, password: string): Promise<{ error: string | null }>;
  signUp(email: string, password: string): Promise<SignUpResult>;
  resendConfirmation(email: string): Promise<ResendConfirmationResult>;
  joinWorkspaceWithCode(code: string): Promise<JoinWorkspaceResult>;
  createWorkspace(name: string): Promise<CreateWorkspaceResult>;
  mintWorkspaceInvite(workspaceId: string): Promise<MintInviteResult>;
  signOut(): Promise<void>;
  refreshSession(): Promise<{ error: string | null }>;
  retryProbe(): Promise<void>;
  currentEpoch(): number;
  isCurrent(epoch: number): boolean;
  runGuarded<T>(epoch: number, work: () => Promise<T>): Promise<GuardedResult<T>>;
  dispose(): void;
}

const WORKSPACE_COLUMNS = "id,display_name";

export async function probeAuthorizedWorkspaces(
  client: DataClientLike,
): Promise<{ workspaces: WorkspaceRef[]; error: string | null }> {
  const { data, error } = await client.from("workspaces").select(WORKSPACE_COLUMNS);
  if (error !== null) {
    return { workspaces: [], error: error.message };
  }
  if (!Array.isArray(data)) {
    return { workspaces: [], error: "Unexpected workspace response." };
  }
  const workspaces: WorkspaceRef[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) {
      continue;
    }
    const record = row as Record<string, unknown>;
    if (typeof record["id"] === "string") {
      workspaces.push({
        id: record["id"],
        displayName: typeof record["display_name"] === "string" ? record["display_name"] : null,
      });
    }
  }
  return { workspaces, error: null };
}

function toUserRef(user: { id: string; email?: string | null }): SessionUserRef {
  return { id: user.id, email: user.email ?? null };
}

export function createSessionManager(
  client: SupabaseLike | null,
  options?: {
    /**
     * Link hint consulted when a probe FAILS. A probe that started while
     * online can fail after the link drops; that network failure must not
     * demote a signed-in session to unauthorized. Defaults to always-online.
     */
    isOnline?: () => boolean;
    /**
     * Awaited at the start of signOut(), before identity is cleared and
     * before the auth sign-out call — e.g. Web Push unsubscribe + server
     * row deletion, which must happen while the session is still valid.
     * A hook failure or hang must never trap the user signed in: errors
     * are swallowed here and sign-out proceeds.
     */
    beforeSignOut?: () => Promise<void> | void;
    /**
     * Origin the email-confirmation link should return to, derived at
     * call time and passed as `emailRedirectTo` on sign-up/resend.
     * Defaults to the browser origin (`currentOrigin`); tests inject a
     * fake. Returning undefined omits the option entirely.
     */
    emailRedirectOrigin?: () => string | undefined;
  },
): SessionManager {
  const isOnline = options?.isOnline ?? ((): boolean => true);
  const beforeSignOut = options?.beforeSignOut;
  const getRedirectOrigin = options?.emailRedirectOrigin ?? currentOrigin;

  function redirectOptions(): { emailRedirectTo: string } | undefined {
    let origin: string | undefined;
    try {
      origin = getRedirectOrigin();
    } catch {
      origin = undefined;
    }
    if (origin === undefined) {
      return undefined;
    }
    // Send origin + "/" so documented `/**` allowlist patterns match
    // uniformly: GoTrue compiles the pattern after a literal "/", which
    // cannot match a slash-less bare-origin redirect URL.
    return { emailRedirectTo: origin.endsWith("/") ? origin : `${origin}/` };
  }
  let state: SessionState = { kind: "initializing" };
  let epoch = 0;
  let disposed = false;
  let subscription: { unsubscribe(): void } | null = null;
  let inflightProbe: { userId: string; promise: Promise<void> } | null = null;
  const listeners = new Set<(snapshot: SessionSnapshot) => void>();
  const tokenListeners = new Set<(token: string | null) => void>();
  let lastEmittedToken: string | null = null;
  let tokenEmitted = false;

  function noteAccessToken(token: string | null): void {
    if (tokenEmitted && token === lastEmittedToken) {
      return;
    }
    tokenEmitted = true;
    lastEmittedToken = token;
    for (const listener of tokenListeners) {
      listener(token);
    }
  }

  function snapshot(): SessionSnapshot {
    const user =
      state.kind === "signed-in" || state.kind === "unauthorized" ? state.user : null;
    const workspaces = state.kind === "signed-in" ? state.workspaces : [];
    return { state, epoch, user, workspaces };
  }

  function emit(): void {
    const snap = snapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function setState(next: SessionState, bump: boolean): void {
    if (bump) {
      epoch += 1;
    }
    state = next;
    emit();
  }

  function currentUser(): SessionUserRef | null {
    return state.kind === "signed-in" || state.kind === "unauthorized" ? state.user : null;
  }

  // Every terminal transition to signed-out bumps the epoch and invalidates
  // any in-flight probe, regardless of whether a user was already applied.
  // During a probe the state is `initializing` and currentUser() is null,
  // yet a late probe result must never resurrect the cleared identity.
  function clearIdentity(error: string | null): void {
    inflightProbe = null;
    setState({ kind: "signed-out", error, notice: null }, true);
  }

  async function runProbe(user: SessionUserRef, probeEpoch: number): Promise<void> {
    if (client === null) {
      return;
    }
    const { workspaces, error } = await probeAuthorizedWorkspaces(client);
    if (disposed || probeEpoch !== epoch) {
      return; // Stale identity: drop the result, never apply it.
    }
    if (error !== null) {
      if (!isOnline()) {
        // The link dropped while this probe was in flight (or before it):
        // a network failure is not evidence about membership. Keep the
        // current state (signed-in stays signed-in with its stale view);
        // the next online trigger re-probes normally.
        return;
      }
      setState({ kind: "unauthorized", user, reason: "probe-error", error }, false);
      return;
    }
    if (workspaces.length === 0) {
      setState({ kind: "unauthorized", user, reason: "no-membership", error: null }, false);
      return;
    }
    setState({ kind: "signed-in", user, workspaces }, false);
  }

  function handleSessionUser(
    sessionUser: { id: string; email?: string | null },
    event: string,
  ): Promise<void> {
    const user = toUserRef(sessionUser);
    if (inflightProbe !== null && inflightProbe.userId === user.id) {
      return inflightProbe.promise;
    }
    const existing = currentUser();
    if (
      existing !== null &&
      existing.id === user.id &&
      (state.kind === "signed-in" || state.kind === "unauthorized")
    ) {
      // Same identity already probed (e.g. TOKEN_REFRESHED): no epoch bump,
      // no re-probe, authorized workspaces stay as they are.
      void event;
      return Promise.resolve();
    }
    const isNewIdentity = existing === null || existing.id !== user.id;
    const probeEpoch = isNewIdentity ? epoch + 1 : epoch;
    if (isNewIdentity) {
      setState({ kind: "initializing" }, true);
    }
    const promise = runProbe(user, probeEpoch).finally(() => {
      if (inflightProbe !== null && inflightProbe.promise === promise) {
        inflightProbe = null;
      }
    });
    inflightProbe = { userId: user.id, promise };
    return promise;
  }

  function handleAuthEvent(event: string, session: SessionLike | null): void {
    if (disposed) {
      return;
    }
    if (event === "SIGNED_IN" || event === "TOKEN_REFRESHED" || event === "SIGNED_OUT") {
      noteAccessToken(session?.access_token ?? null);
    }
    if (session === null || session.user === null) {
      if (event === "SIGNED_OUT" || currentUser() !== null || inflightProbe !== null) {
        clearIdentity(null);
      }
      return;
    }
    void handleSessionUser(session.user, event);
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    onAccessTokenChange(listener) {
      tokenListeners.add(listener);
      return () => {
        tokenListeners.delete(listener);
      };
    },

    getSnapshot() {
      return snapshot();
    },

    async init() {
      if (client === null) {
        setState({ kind: "config-missing" }, false);
        return;
      }
      if (subscription === null) {
        subscription = client.auth.onAuthStateChange(handleAuthEvent).data.subscription;
      }
      const { data, error } = await client.auth.getSession();
      if (disposed) {
        return;
      }
      if (error !== null) {
        clearIdentity(error.message);
        return;
      }
      if (data.session !== null && data.session.user !== null) {
        noteAccessToken(data.session.access_token ?? null);
        await handleSessionUser(data.session.user, "INITIAL_SESSION");
        return;
      }
      if (state.kind === "initializing") {
        clearIdentity(null);
      }
    },

    async signIn(email, password) {
      if (client === null) {
        return { error: "Sign-in is not configured." };
      }
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (disposed) {
        return { error: error?.message ?? null };
      }
      if (error !== null || data.session === null || data.session.user === null) {
        const message = error?.message ?? "Sign-in failed.";
        clearIdentity(message);
        return { error: message };
      }
      noteAccessToken(data.session.access_token ?? null);
      await handleSessionUser(data.session.user, "SIGNED_IN");
      return { error: null };
    },

    async signUp(email, password) {
      if (client === null) {
        return { status: "error", error: "Sign-up is not configured." };
      }
      const { data, error } = await client.auth.signUp({
        email,
        password,
        options: redirectOptions(),
      });
      if (error !== null) {
        const message = signUpErrorMessage(error.message);
        if (!disposed) {
          clearIdentity(message);
        }
        return { status: "error", error: message };
      }
      if (disposed) {
        return { status: "error", error: "Sign-up failed. Please try again." };
      }
      if (data.session !== null && data.session.user !== null) {
        // Instant confirmation: proceed exactly like password sign-in,
        // including the membership probe that may land the fresh account
        // in the no-workspace state.
        noteAccessToken(data.session.access_token ?? null);
        await handleSessionUser(data.session.user, "SIGNED_IN");
        return { status: "signed-in" };
      }
      if (data.user !== null) {
        // No session: the account exists but is not signed in. Never
        // fabricate a signed-in state — the notice sends the user to
        // their inbox, after which the ordinary sign-in path applies.
        setState(
          { kind: "signed-out", error: null, notice: SIGN_UP_CONFIRMATION_NOTICE },
          true,
        );
        return { status: "confirmation-pending", notice: SIGN_UP_CONFIRMATION_NOTICE };
      }
      const message = "Sign-up failed. Please try again.";
      clearIdentity(message);
      return { status: "error", error: message };
    },

    async resendConfirmation(email) {
      if (client === null) {
        return { status: "error", error: "Sign-up is not configured." };
      }
      const { error } = await client.auth.resend({
        type: "signup",
        email,
        options: redirectOptions(),
      });
      if (error !== null) {
        return { status: "error", error: resendErrorMessage(error.message) };
      }
      if (disposed) {
        return { status: "error", error: "Confirmation email could not be sent. Please try again." };
      }
      return { status: "sent" };
    },

    async joinWorkspaceWithCode(code) {
      // The code is a credential: it is used for this one RPC only, never
      // stored, logged, or echoed back. Every failure returns the same
      // generic message so the result cannot be used as an oracle for
      // whether a code exists, was used, or has expired.
      const user = currentUser();
      const trimmed = code.trim();
      if (
        client === null ||
        client.rpc === undefined ||
        user === null ||
        trimmed === ""
      ) {
        return { status: "error", error: INVITE_CODE_GENERIC_ERROR };
      }
      const rpcEpoch = epoch;
      let data: unknown;
      try {
        const result = await client.rpc("join_workspace_with_code", {
          p_code: trimmed,
        });
        if (result.error !== null) {
          return { status: "error", error: INVITE_CODE_GENERIC_ERROR };
        }
        data = result.data;
      } catch {
        return { status: "error", error: INVITE_CODE_GENERIC_ERROR };
      }
      if (typeof data !== "string" || data.trim() === "") {
        return { status: "error", error: INVITE_CODE_GENERIC_ERROR };
      }
      if (disposed || rpcEpoch !== epoch) {
        // The identity changed while the RPC was in flight; never claim
        // a join into a session that is no longer current.
        return { status: "error", error: INVITE_CODE_GENERIC_ERROR };
      }
      // Membership was granted server-side: re-probe so the picker shows
      // the joined workspace. A probe failure here (e.g. the link just
      // dropped) keeps the honest unauthorized/probe-error state and
      // the retry path, without denying that the join succeeded.
      await runProbe(user, rpcEpoch);
      return { status: "joined", workspaceId: data };
    },

    async createWorkspace(name) {
      const user = currentUser();
      const trimmed = name.trim();
      if (trimmed === "") {
        return { status: "error", error: "Enter a workspace name." };
      }
      if (client === null || client.rpc === undefined || user === null) {
        return { status: "error", error: CREATE_WORKSPACE_GENERIC_ERROR };
      }
      const rpcEpoch = epoch;
      let data: unknown;
      try {
        const result = await client.rpc("create_workspace", {
          p_name: trimmed,
        });
        if (result.error !== null) {
          return { status: "error", error: CREATE_WORKSPACE_GENERIC_ERROR };
        }
        data = result.data;
      } catch {
        return { status: "error", error: CREATE_WORKSPACE_GENERIC_ERROR };
      }
      if (typeof data !== "string" || data.trim() === "") {
        return { status: "error", error: CREATE_WORKSPACE_GENERIC_ERROR };
      }
      if (disposed || rpcEpoch !== epoch) {
        return { status: "error", error: CREATE_WORKSPACE_GENERIC_ERROR };
      }
      await runProbe(user, rpcEpoch);
      return { status: "created", workspaceId: data };
    },

    async mintWorkspaceInvite(workspaceId) {
      const user = currentUser();
      if (
        client === null ||
        client.rpc === undefined ||
        user === null ||
        workspaceId.trim() === ""
      ) {
        return { status: "error", error: MINT_INVITE_GENERIC_ERROR };
      }
      const rpcEpoch = epoch;
      let data: unknown;
      try {
        const result = await client.rpc("mint_workspace_invite", {
          p_workspace_id: workspaceId,
        });
        if (result.error !== null) {
          return { status: "error", error: MINT_INVITE_GENERIC_ERROR };
        }
        data = result.data;
      } catch {
        return { status: "error", error: MINT_INVITE_GENERIC_ERROR };
      }
      // The minted code is returned to the caller (the view) exactly
      // once; the manager keeps no copy of it.
      if (typeof data !== "string" || data.trim() === "") {
        return { status: "error", error: MINT_INVITE_GENERIC_ERROR };
      }
      if (disposed || rpcEpoch !== epoch) {
        return { status: "error", error: MINT_INVITE_GENERIC_ERROR };
      }
      return { status: "minted", code: data };
    },

    async signOut() {
      if (beforeSignOut !== undefined) {
        try {
          await beforeSignOut();
        } catch {
          // Proceed to sign out regardless: a failed pre-sign-out hook
          // (e.g. push unsubscribe) must never trap the user signed in.
        }
      }
      // Clear local identity synchronously first: the epoch bump drops any
      // in-flight work for the previous identity immediately, before the
      // network call settles.
      clearIdentity(null);
      if (client === null) {
        return;
      }
      const result = await client.auth.signOut();
      if (result.error !== null) {
        // auth-js keeps the persisted session when the global logout call
        // fails (e.g. offline/5xx), and autoRefresh could later resurrect
        // it via TOKEN_REFRESHED or on reload. Force local removal so the
        // signed-out state the user sees is actually true.
        await client.auth.signOut({ scope: "local" });
      }
    },

    async refreshSession() {
      if (client === null) {
        return { error: "Sign-in is not configured." };
      }
      const { data, error } = await client.auth.refreshSession();
      if (disposed) {
        return { error: error?.message ?? null };
      }
      if (error !== null || data.session === null || data.session.user === null) {
        const message = error?.message ?? "Session expired. Sign in again.";
        clearIdentity(message);
        return { error: message };
      }
      noteAccessToken(data.session.access_token ?? null);
      await handleSessionUser(data.session.user, "TOKEN_REFRESHED");
      return { error: null };
    },

    async retryProbe() {
      const user = currentUser();
      if (user === null || client === null) {
        return;
      }
      if (inflightProbe !== null && inflightProbe.userId === user.id) {
        await inflightProbe.promise;
        return;
      }
      inflightProbe = null;
      const promise = runProbe(user, epoch).finally(() => {
        if (inflightProbe !== null && inflightProbe.promise === promise) {
          inflightProbe = null;
        }
      });
      inflightProbe = { userId: user.id, promise };
      await promise;
    },

    currentEpoch() {
      return epoch;
    },

    isCurrent(candidate) {
      return !disposed && candidate === epoch;
    },

    async runGuarded(candidate, work) {
      if (disposed || candidate !== epoch) {
        return { status: "dropped" };
      }
      const value = await work();
      if (disposed || candidate !== epoch) {
        return { status: "dropped" };
      }
      return { status: "ok", value };
    },

    dispose() {
      disposed = true;
      epoch += 1;
      inflightProbe = null;
      subscription?.unsubscribe();
      subscription = null;
      listeners.clear();
      tokenListeners.clear();
    },
  };
}
