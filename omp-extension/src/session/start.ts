// Session-start binding: ensure the workspace daemon, then register
// this OMP session with it.
//
// Order matters:
//   1. ensureDaemon (discovery validation → health adopt or spawn)
//   2. POST /agents/register — the authoritative write (agent row upsert;
//      also registers local delivery eligibility daemon-side)
//   3. POST /sessions/register — transport-only complement, only after
//      the agent write succeeded; never an alternate success path
//
// A failure at step 2 is a registration failure even when the listener
// is perfectly healthy; RegistrationError keeps those stages distinct.
//
// Re-registration safety: /agents/register is an upsert keyed by
// (workspace_id, agent_id = session_id) that sets role + online status,
// and /sessions/register is a local registry upsert. Repeating the same
// session + role after a daemon restart or an ambiguous failure
// converges on the same row/registry entry, so ensureRegistered may
// safely re-register the identical payload — it never replays a
// different mutation.
//
// Register-attempt bounds: a cold daemon's first upstream write can
// outlast a single attempt — the attempt's own deadline fires and its
// fetch aborts while the daemon is still writing. Each register call
// therefore runs under the binding's own AbortController (never a host
// handler signal) with a per-attempt timeout, bounded retries on
// abort/unreachable failures only, exponential backoff, and a total
// deadline inside the host's 30s dispatched-handler budget. Exhaustion
// throws RegistrationError and never marks the session registered;
// HTTP answers and payload mismatches are never retried. Cancelling
// the binding (session teardown) aborts the in-flight attempt and
// stops the loop at once; the abort surfaces as an AbortError, not a
// registration verdict. Concurrent ensureRegistered callers join the
// single in-flight sequence instead of registering twice.
import { ensureDaemon, type DaemonConnection, type EnsureOptions, type Logger } from "../daemon/launcher.js";
import {
  abortError,
  DaemonUnreachableError,
  isAbortError,
  type AgentRow,
  type DaemonClient,
} from "../daemon/client.js";
import type { ExtensionContextLike } from "../types.js";

export type DaemonRole = "main" | "subagent";

/** OMP agent kind → daemon role: only `main` maps to `main`; `sub` → `subagent`. */
export function mapAgentRole(kind: string): DaemonRole {
  if (kind === "main") return "main";
  if (kind === "sub") return "subagent";
  throw new Error(`unknown OMP agent kind: ${JSON.stringify(kind)} (expected "main" or "sub")`);
}

export type RegistrationStage = "agent-register" | "session-register";

/** Bounded retry policy for one register call (agent or session). */
export interface RegisterRetryOptions {
  /** Total attempts including the first. Default 4. */
  maxAttempts?: number;
  /** Per-attempt deadline in ms. Default 10_000 (the client default). */
  timeoutMs?: number;
  /** First backoff delay in ms; doubles per attempt. Default 250. */
  baseDelayMs?: number;
  /** Backoff ceiling in ms. Default 2_000. */
  maxDelayMs?: number;
  /** Total window for one register call in ms, across attempts.
   * Default 25_000 — inside the host's 30s dispatched-handler budget. */
  deadlineMs?: number;
}

const DEFAULT_REGISTER_RETRY: Required<RegisterRetryOptions> = {
  maxAttempts: 4,
  timeoutMs: 10_000,
  baseDelayMs: 250,
  maxDelayMs: 2_000,
  deadlineMs: 25_000,
};

function resolveRegisterRetry(opts: RegisterRetryOptions): Required<RegisterRetryOptions> {
  const resolved = { ...DEFAULT_REGISTER_RETRY, ...opts };
  if (!Number.isInteger(resolved.maxAttempts) || resolved.maxAttempts < 1) {
    throw new Error(`register retry maxAttempts must be a positive integer, got ${resolved.maxAttempts}`);
  }
  if (
    !(resolved.timeoutMs > 0) ||
    !(resolved.deadlineMs > 0) ||
    resolved.baseDelayMs < 0 ||
    resolved.maxDelayMs < 0
  ) {
    throw new Error("register retry timeoutMs/deadlineMs must be positive and delays non-negative");
  }
  return resolved;
}

/** Sleep that resolves promptly when `signal` aborts (caller rechecks). */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  const onAbort = (): void => {
    clearTimeout(timer);
    resolve();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return promise;
}

export class RegistrationError extends Error {
  readonly stage: RegistrationStage;
  /** True when /health succeeded before the failed registration step. */
  readonly healthyListener: boolean;
  /** The persisted agent row, present when the session complement failed. */
  readonly agentRow: AgentRow | null;
  constructor(stage: RegistrationStage, healthyListener: boolean, cause: unknown, agentRow: AgentRow | null = null) {
    super(
      `${stage} failed${healthyListener ? " (daemon listener healthy)" : ""}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "RegistrationError";
    this.stage = stage;
    this.healthyListener = healthyListener;
    this.agentRow = agentRow;
  }
}

export interface RegistrationResult {
  workspaceId: string;
  sessionId: string;
  role: DaemonRole;
  daemonPid: number | null;
  daemonStartedAt: string | null;
  spawned: boolean;
  agentRow: AgentRow;
}

export interface SessionBindingOptions {
  workspaceDir: string;
  sessionId: string;
  role: DaemonRole;
  ensure?: EnsureOptions;
  logger?: Logger;
  registerRetry?: RegisterRetryOptions;
}

export class SessionBinding {
  readonly workspaceDir: string;
  readonly sessionId: string;
  readonly role: DaemonRole;
  private readonly ensureOpts: EnsureOptions;
  private readonly logger: Logger | undefined;
  private readonly registerRetry: Required<RegisterRetryOptions>;
  /** Owned by this binding, never by a host handler: one controller
   * governs every register attempt; teardown aborts it. */
  private readonly registrationController = new AbortController();
  private inFlightRegistration: Promise<RegistrationResult> | null = null;
  private connection: DaemonConnection | null = null;
  registration: RegistrationResult | null = null;

  constructor(opts: SessionBindingOptions) {
    this.workspaceDir = opts.workspaceDir;
    this.sessionId = opts.sessionId;
    this.role = opts.role;
    this.ensureOpts = opts.ensure ?? {};
    this.logger = opts.logger;
    this.registerRetry = resolveRegisterRetry(opts.registerRetry ?? {});
  }

  private log(message: string, fields?: Record<string, unknown>): void {
    this.logger?.(message, fields);
  }

  /**
   * Ensure the daemon and this session's registration on it. Later tools
   * call this before using the connection: when the daemon identity
   * (pid + started_at) is unchanged and health still answers, the cached
   * registration is reused; after daemon loss/restart the session is
   * re-registered (idempotent upsert, same payload) before use.
   */
  async ensureRegistered(): Promise<RegistrationResult> {
    // Concurrent callers (tools, heartbeat, inbox during a daemon-loss
    // re-register) join the one in-flight sequence — never a second,
    // racing registration of the same payload.
    if (this.inFlightRegistration !== null) return this.inFlightRegistration;
    const run = this.ensureRegisteredOnce();
    this.inFlightRegistration = run;
    try {
      return await run;
    } finally {
      if (this.inFlightRegistration === run) this.inFlightRegistration = null;
    }
  }

  /**
   * Cancel any in-flight registration attempt and its pending
   * retries: session teardown calls this so a departing session never
   * registers (or re-registers) after its record is gone. The waiting
   * caller sees an AbortError, never a registration verdict. A
   * cancelled binding is dead — teardown discards it.
   */
  cancelPendingRegistration(): void {
    this.registrationController.abort();
  }

  private async ensureRegisteredOnce(): Promise<RegistrationResult> {
    if (this.registrationController.signal.aborted) throw abortError();
    if (this.connection !== null && this.registration !== null) {
      const cached = await this.freshCacheHit(this.connection);
      if (cached !== null) return cached;
    }
    const conn = await ensureDaemon(this.workspaceDir, this.ensureOpts);
    this.connection = conn;
    const result = await this.registerOn(conn);
    this.registration = result;
    this.log("session registered", {
      session_id: result.sessionId,
      role: result.role,
      workspace_id: result.workspaceId,
      daemon_pid: result.daemonPid,
      spawned: result.spawned,
    });
    return result;
  }

  /**
   * The session-bound daemon client for later tools: ensures/registers
   * first (re-registering after daemon loss), then returns the live
   * authenticated loopback client. Throws when the daemon cannot be
   * ensured or the session cannot be registered.
   */
  async getClient(): Promise<DaemonClient> {
    await this.ensureRegistered();
    if (this.connection === null) {
      throw new Error("together-code: daemon connection unavailable after registration");
    }
    return this.connection.client;
  }

  /**
   * The already-established daemon client, or null when this binding
   * has not connected yet. Shutdown paths use this instead of
   * `getClient()`: teardown must never re-ensure (spawn/adopt) a
   * daemon or re-register (mark online) a departing session just to
   * say goodbye — a dead daemon stays honestly unreachable.
   */
  cachedClient(): DaemonClient | null {
    return this.connection?.client ?? null;
  }

  /**
   * This session's daemon agent id: the registered row's `agent_id`
   * when known, else the session id (the daemon's registration
   * default). Heartbeat/shutdown beats carry both ids.
   */
  agentId(): string {
    const rowId = this.registration?.agentRow.agent_id;
    return rowId !== undefined && rowId !== "" ? rowId : this.sessionId;
  }

  private async freshCacheHit(conn: DaemonConnection): Promise<RegistrationResult | null> {
    try {
      const health = await conn.client.health(2_000);
      if (
        health.ok === true &&
        health.workspace_id === conn.workspaceId &&
        health.pid === conn.pid &&
        health.started_at === conn.startedAt
      ) {
        return this.registration;
      }
    } catch {
      // Daemon gone or replaced: fall through to re-ensure + re-register.
    }
    return null;
  }

  /**
   * One register call under the bounded retry policy: the binding's
   * own signal plus a fresh per-attempt timeout (clipped to the total
   * deadline), retrying only failures where the transport never
   * completed — the attempt deadline fired (unreachable/abort) while
   * this binding is still live. An HTTP answer is definitive and
   * never retried. Exhaustion rethrows the last failure for the
   * caller to wrap; teardown cancellation throws AbortError at once.
   */
  private async registerWithRetry<T>(
    stage: RegistrationStage,
    call: (signal: AbortSignal, timeoutMs: number) => Promise<T>,
  ): Promise<T> {
    const signal = this.registrationController.signal;
    const { maxAttempts, timeoutMs, baseDelayMs, maxDelayMs, deadlineMs } = this.registerRetry;
    const deadline = Date.now() + deadlineMs;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) throw abortError();
      const remainingMs = deadline - Date.now();
      if (attempt > 1 && remainingMs <= 0) break;
      try {
        return await call(signal, Math.min(timeoutMs, remainingMs));
      } catch (err) {
        lastError = err;
        if (signal.aborted) throw abortError();
        if (!(err instanceof DaemonUnreachableError || isAbortError(err))) throw err;
        if (attempt === maxAttempts) break;
        const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        this.log("register attempt aborted or unreachable; retrying", {
          stage,
          attempt,
          next_attempt: attempt + 1,
          delay_ms: delayMs,
          error: err instanceof Error ? err.message : String(err),
        });
        await abortableDelay(delayMs, signal);
        if (signal.aborted) throw abortError();
        if (Date.now() >= deadline) break;
      }
    }
    this.log("register retry exhausted", {
      stage,
      attempts: maxAttempts,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
    throw lastError ?? abortError();
  }

  private async registerOn(conn: DaemonConnection): Promise<RegistrationResult> {
    let agentRow: AgentRow;
    try {
      agentRow = await this.registerWithRetry("agent-register", (signal, timeoutMs) =>
        conn.client.registerAgent(
          {
            sessionId: this.sessionId,
            role: this.role,
            workspaceId: conn.workspaceId,
          },
          { signal, timeoutMs },
        ),
      );
    } catch (err) {
      if (isAbortError(err)) throw err; // teardown cancellation, not a verdict
      // Registration failure is distinct from a healthy listener: health
      // succeeded inside ensureDaemon, but the agent write did not land.
      // Do not fall back to /sessions/register as an alternate success.
      throw new RegistrationError("agent-register", true, err);
    }
    if (agentRow.workspace_id !== undefined && agentRow.workspace_id !== conn.workspaceId) {
      throw new RegistrationError(
        "agent-register",
        true,
        new Error(
          `agent row workspace ${agentRow.workspace_id} != daemon workspace ${conn.workspaceId}`,
        ),
      );
    }
    if (agentRow.role !== undefined && agentRow.role !== this.role) {
      throw new RegistrationError(
        "agent-register",
        true,
        new Error(`agent row role ${agentRow.role} != session role ${this.role}`),
      );
    }
    try {
      await this.registerWithRetry("session-register", (signal, timeoutMs) =>
        conn.client.registerSession(
          { sessionId: this.sessionId, role: this.role },
          { signal, timeoutMs },
        ),
      );
    } catch (err) {
      if (isAbortError(err)) throw err; // teardown cancellation, not a verdict
      throw new RegistrationError("session-register", true, err, agentRow);
    }
    return {
      workspaceId: conn.workspaceId,
      sessionId: this.sessionId,
      role: this.role,
      daemonPid: conn.pid,
      daemonStartedAt: conn.startedAt,
      spawned: conn.spawned,
      agentRow,
    };
  }
}

export interface SessionStartDeps {
  ensure?: EnsureOptions;
  logger?: Logger;
  registerRetry?: RegisterRetryOptions;
}

/**
 * Handle one OMP `session_start`: read the real session id + agent kind
 * from the handler context, bind them to the workspace daemon, and
 * register. Throws on any ensure/registration failure (health adoption
 * of the wrong workspace included); callers surface it loudly.
 */
export async function handleSessionStart(
  ctx: ExtensionContextLike,
  deps: SessionStartDeps = {},
): Promise<SessionBinding> {
  const sessionId = ctx.sessionManager.getSessionId();
  if (sessionId.trim() === "") {
    throw new Error("OMP session_start delivered an empty session id");
  }
  const role = mapAgentRole(ctx.agent.kind);
  const binding = new SessionBinding({
    workspaceDir: ctx.cwd,
    sessionId,
    role,
    ...(deps.ensure !== undefined ? { ensure: deps.ensure } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...(deps.registerRetry !== undefined ? { registerRetry: deps.registerRetry } : {}),
  });
  await binding.ensureRegistered();
  return binding;
}
