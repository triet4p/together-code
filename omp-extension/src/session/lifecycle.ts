// Per-session liveness: one heartbeat loop per registered session
// plus clean-shutdown teardown of that session's owned work.
//
// Ownership split (daemon contracts in `daemon/internal/`):
//   - The daemon's own heartbeat (`internal/heartbeat`, default
//     interval 15s from `internal/config` `DefaultHeartbeat`, stale
//     after `DefaultMissedThreshold` = 3 consecutive failed beats,
//     i.e. ~45s) is workspace/entrypoint-level: it beats at most one
//     configured agent identity. It never beats the rows this
//     extension registers per OMP session.
//   - This module is the per-session owner: every registered OMP
//     session (main or subagent) beats its OWN agents row via
//     POST /agents/heartbeat with its session_id + agent_id.
//
// Cadence: DEFAULT_HEARTBEAT_INTERVAL_MS = 10s sits safely below the
// daemon stale window (~45s = 3 misses × 15s): up to three lost
// extension beats still leave the row inside the window a consumer
// using the daemon thresholds would apply, and one beat is not a
// per-second write load. Registration already stamps the row online;
// the loop beats immediately on start, then once per interval.
//
// Shutdown semantics (daemon `internal/proxy` ShutdownAgent +
// `internal/transport` handleProxyShutdownAgent):
//   - POST /agents/shutdown defaults to `attention_needed`; clean
//     shutdown therefore always sends explicit `status: "offline"`
//     with the departing session_id. On success the daemon also
//     unregisters that session's local delivery eligibility.
//   - If that write fails but the daemon is still reachable, the
//     fallback is POST /sessions/unregister {session_id}, which
//     removes ONLY local delivery eligibility — it does not attest
//     any persisted agents.status, and the outcome says so.
//   - If neither write succeeds (daemon unreachable), teardown
//     reports `unreachable` honestly: nothing about the upstream
//     row is invented, and no task state is ever inferred from a
//     lifecycle event. This module writes no task rows at all — its
//     transport surface is exactly heartbeat/shutdown/unregister.
//
// Teardown order is drain-then-write, deliberately: the heartbeat
// and inbox loops are cancelled and awaited FIRST, and only then is
// the offline write sent. A beat landing after the offline write
// would stamp the row back online (`HeartbeatAgent` always sets
// online), resurrecting a departed session. Cancelling first makes
// "no post-disposal beat or forward" structural, not racy.
//
// Host budget: OMP dispatches `session_shutdown` handlers with a
// 2-second budget (`omp://extensions.md`: "session_shutdown handlers
// run concurrently with a 2-second budget"). Teardown therefore
// runs inside a derived 1800ms ceiling — drain ≤450ms (25%),
// primary offline write ≤1080ms (60%), unregister fallback ≤450ms
// (25%) — with every phase also capped by the time remaining to the
// ceiling. A phase that exhausts its slice settles teardown
// honestly instead of overrunning the host: the fallback runs only
// after a FAST primary failure with budget left; a primary that
// hangs to its deadline yields `unreachable` with no fallback claim.
import { isAbortError, type AgentRow } from "../daemon/client.js";
import type { Logger } from "../daemon/launcher.js";

/**
 * Default per-session beat cadence. Safely below the daemon stale
 * window (~45s: 3 missed beats × the daemon's 15s default interval,
 * `daemon/internal/heartbeat/heartbeat.go` +
 * `daemon/internal/config/config.go` `DefaultHeartbeat`).
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * Total teardown ceiling, derived from the host's 2-second
 * `session_shutdown` budget with headroom to settle the handler:
 * drain ≤25% (450ms), primary offline write ≤60% (1080ms),
 * unregister fallback ≤25% (450ms), each phase additionally capped
 * by the budget remaining when it starts.
 */
export const TEARDOWN_BUDGET_MS = 1_800;
const DRAIN_BUDGET_FRACTION = 0.25;
const WRITE_BUDGET_FRACTION = 0.6;
const FALLBACK_BUDGET_FRACTION = 0.25;

/** Transport surface the lifecycle needs (DaemonClient satisfies it). */
export interface LifecycleTransportLike {
  heartbeatAgent(
    input: { sessionId: string; agentId?: string },
    opts?: { signal?: AbortSignal; timeoutMs?: number | null },
  ): Promise<AgentRow>;
  shutdownAgent(
    input: { sessionId: string; agentId?: string; status: string },
    opts?: { signal?: AbortSignal; timeoutMs?: number | null },
  ): Promise<AgentRow>;
  unregisterSession(
    input: { sessionId: string },
    opts?: { signal?: AbortSignal; timeoutMs?: number | null },
  ): Promise<Record<string, unknown>>;
}

export interface HeartbeatStats {
  /** Beat attempts started. */
  attempts: number;
  /** Beats the daemon accepted (row stamped online + fresh). */
  succeeded: number;
  /** Attempts that failed without a caller abort (logged, loop continues). */
  failures: number;
}

export interface SessionHeartbeatHandle {
  sessionId: string;
  agentId: string;
  /** Stop the loop promptly: aborts any in-flight beat/sleep. Idempotent. */
  cancel: () => void;
  /** Settles with final stats when the loop has fully exited. */
  done: Promise<HeartbeatStats>;
  /** Live stats snapshot (attempts/succeeded/failures so far). */
  stats: () => HeartbeatStats;
}

/** Minimal binding surface the heartbeat needs from the T1 binding. */
export interface HeartbeatBindingLike {
  sessionId: string;
  getClient: () => Promise<LifecycleTransportLike>;
  agentId: () => string;
}

export interface StartHeartbeatDeps {
  /** Beat interval; default DEFAULT_HEARTBEAT_INTERVAL_MS. */
  intervalMs?: number;
  /** Transport resolver per iteration (production: binding.getClient(),
   * which re-ensures/re-registers after daemon loss). Defaults to the
   * binding's own getClient. */
  getTransport?: () => Promise<LifecycleTransportLike>;
  /** Identity recheck per iteration: when false the loop exits
   * instead of beating under a stale identity (supersession). */
  isCurrent?: () => boolean;
  /** Optional external abort linked into the loop's own signal. */
  signal?: AbortSignal;
  logger?: Logger;
}

/** Sleep that resolves promptly when `signal` aborts. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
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

/** Marker error for a phase that exhausted its teardown-budget slice. */
class TeardownDeadlineError extends Error {
  constructor(phase: string, ms: number) {
    super(`${phase} exceeded teardown budget slice (${ms}ms)`);
    this.name = "TeardownDeadlineError";
  }
}

/**
 * Race `promise` against `ms`; on expiry invoke `onTimeout` (abort
 * the in-flight request) and reject with `makeTimeout()`. The raced
 * promise keeps its handlers attached via the race, so a late
 * settlement never surfaces as an unhandled rejection.
 */
function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  makeTimeout: () => Error,
  onTimeout?: () => void,
): Promise<T> {
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    onTimeout?.();
    reject(makeTimeout());
  }, ms);
  promise.then(
    (value) => {
      clearTimeout(timer);
      resolve(value);
    },
    (err: unknown) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    },
  );
  return raced;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Start the per-session heartbeat loop for one registered session.
 * Beats immediately, then once per interval, each time as the
 * session's own identity (session_id + agent_id from the binding).
 * A failed beat (daemon lost, upstream write error) is counted and
 * logged and the loop continues — liveness is refreshed on the next
 * iteration through a freshly resolved transport; one missed beat
 * is inside the stale window by construction (see header).
 */
export function startSessionHeartbeat(
  binding: HeartbeatBindingLike,
  deps: StartHeartbeatDeps = {},
): SessionHeartbeatHandle {
  const log = deps.logger ?? ((): void => undefined);
  const intervalMs = deps.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const sessionId = binding.sessionId;
  const agentId = binding.agentId();
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  if (deps.signal !== undefined) {
    if (deps.signal.aborted) controller.abort();
    else deps.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const stats: HeartbeatStats = { attempts: 0, succeeded: 0, failures: 0 };

  const done = (async (): Promise<HeartbeatStats> => {
    const signal = controller.signal;
    try {
      while (!signal.aborted) {
        if (deps.isCurrent !== undefined && !deps.isCurrent()) {
          log("heartbeat loop stopped: session is no longer current", { session_id: sessionId });
          break;
        }
        stats.attempts++;
        try {
          const getTransport = deps.getTransport ?? (() => binding.getClient());
          const transport = await getTransport();
          if (signal.aborted) break;
          await transport.heartbeatAgent({ sessionId, agentId }, { signal });
          stats.succeeded++;
        } catch (err) {
          if (isAbortError(err) || signal.aborted) break;
          stats.failures++;
          log("session heartbeat beat failed; will retry next interval", {
            session_id: sessionId,
            agent_id: agentId,
            error: errorText(err),
          });
        }
        await abortableSleep(intervalMs, signal);
      }
      return { ...stats };
    } finally {
      deps.signal?.removeEventListener("abort", onExternalAbort);
    }
  })();

  return {
    sessionId,
    agentId,
    cancel: () => controller.abort(),
    done,
    stats: () => ({ ...stats }),
  };
}

/**
 * What a teardown actually established daemon-side. `unreachable`
 * claims NOTHING upstream: the writes never landed, so no persisted
 * status may be inferred from it.
 */
export type SessionTeardownOutcome =
  | { kind: "offline"; sessionId: string; agentId: string }
  | { kind: "local-unregister"; sessionId: string; agentId: string; cause: string }
  | { kind: "unreachable"; sessionId: string; agentId: string; cause: string }
  | { kind: "drained-only"; sessionId: string; agentId: string };

export interface TeardownSessionDeps {
  sessionId: string;
  agentId: string;
  /** This session's heartbeat loop handle, or null when never started / already drained. */
  lifecycle: SessionHeartbeatHandle | null;
  /** This session's inbox job handle (main only), or null. */
  inboxJob: { cancel: () => void; done: Promise<unknown> } | null;
  /**
   * Already-connected daemon client of the DEPARTING binding, or
   * null. Teardown never re-ensures a daemon just to shut down.
   */
  transport: LifecycleTransportLike | null;
  /**
   * Send the explicit offline shutdown write (clean shutdown and
   * replacement of a *different* session). False for a same-session
   * restart, where the identity lives on under the new binding and
   * an offline write would race the fresh registration online.
   */
  sendOffline: boolean;
  /**
   * Total teardown ceiling in ms (default TEARDOWN_BUDGET_MS, derived
   * from the host's 2s `session_shutdown` budget). Phase slices are
   * fractions of this budget, each also capped by what remains.
   */
  budgetMs?: number;
  logger?: Logger;
}

/**
 * Tear down ONE session's owned work and (unless `sendOffline` is
 * false) record its clean shutdown daemon-side, all inside the
 * teardown budget (see header):
 *   1. cancel heartbeat + inbox job; await settle up to the drain
 *      slice (in-flight poll/beat aborted via their signals; on
 *      drain timeout the loops are already cancelled — forwarding
 *      and beating both recheck the abort signal synchronously, so
 *      no post-disposal forward/beat can occur — and teardown
 *      proceeds, logging the timeout honestly);
 *   2. POST /agents/shutdown {session_id, agent_id, status:"offline"}
 *      bounded by the write slice and the remaining budget;
 *   3. only on a FAST shutdown-write failure with budget remaining,
 *      POST /sessions/unregister {session_id} (local eligibility
 *      removal ONLY), bounded by the fallback slice;
 *   4. a primary write that hangs to its deadline, an exhausted
 *      budget, or a failed fallback report `unreachable` — never an
 *      invented offline status, and no fallback claim is made for a
 *      hung primary.
 * Only the departing identity is written; other sessions' loops and
 * rows are untouched, and no task write exists on this path.
 */
export async function teardownSessionLifecycle(
  deps: TeardownSessionDeps,
): Promise<SessionTeardownOutcome> {
  const log = deps.logger ?? ((): void => undefined);
  const { sessionId, agentId } = deps;
  const budgetMs = deps.budgetMs ?? TEARDOWN_BUDGET_MS;
  const startedAt = Date.now();
  const remainingMs = (): number => budgetMs - (Date.now() - startedAt);

  // Step 1: drain this session's loops before any shutdown write,
  // bounded by the drain slice and the remaining budget.
  deps.lifecycle?.cancel();
  deps.inboxJob?.cancel();
  const drained: Promise<unknown>[] = [];
  if (deps.lifecycle !== null) drained.push(deps.lifecycle.done);
  if (deps.inboxJob !== null) drained.push(deps.inboxJob.done);
  if (drained.length > 0) {
    const drainSliceMs = Math.max(0, Math.min(budgetMs * DRAIN_BUDGET_FRACTION, remainingMs()));
    try {
      await withDeadline(Promise.allSettled(drained), drainSliceMs, () =>
        new TeardownDeadlineError("lifecycle drain", drainSliceMs),
      );
    } catch (err) {
      if (!(err instanceof TeardownDeadlineError)) throw err;
      log("session lifecycle drain exceeded budget slice; loops cancelled, proceeding", {
        session_id: sessionId,
        agent_id: agentId,
        error: err.message,
      });
    }
  }

  if (!deps.sendOffline) {
    log("session lifecycle drained without shutdown write (same-session restart)", {
      session_id: sessionId,
      agent_id: agentId,
    });
    return { kind: "drained-only", sessionId, agentId };
  }

  const transport = deps.transport;
  if (transport === null) {
    const cause = "no connected daemon client for shutdown write";
    log("session shutdown UNREACHABLE: no persisted offline status claimed", {
      session_id: sessionId,
      agent_id: agentId,
      error: cause,
    });
    return { kind: "unreachable", sessionId, agentId, cause };
  }

  const unreachable = (cause: string): SessionTeardownOutcome => {
    log("session shutdown UNREACHABLE: daemon unreachable, no offline status claimed", {
      session_id: sessionId,
      agent_id: agentId,
      error: cause,
    });
    return { kind: "unreachable", sessionId, agentId, cause };
  };

  // Step 2: the primary offline write, bounded by its slice and by
  // whatever budget remains. A client that ignores its own deadline
  // is still raced here, so the host budget is never overrun.
  const writeSliceMs = Math.min(budgetMs * WRITE_BUDGET_FRACTION, remainingMs());
  if (writeSliceMs <= 0) {
    return unreachable("teardown budget exhausted before offline write");
  }
  const writeController = new AbortController();
  try {
    await withDeadline(
      transport.shutdownAgent(
        { sessionId, agentId, status: "offline" },
        { signal: writeController.signal, timeoutMs: writeSliceMs },
      ),
      writeSliceMs,
      () => new TeardownDeadlineError("offline shutdown write", writeSliceMs),
      () => writeController.abort(),
    );
    log("session shutdown recorded offline", { session_id: sessionId, agent_id: agentId });
    return { kind: "offline", sessionId, agentId };
  } catch (shutdownErr) {
    const cause = errorText(shutdownErr);
    if (shutdownErr instanceof TeardownDeadlineError) {
      // Hung primary: claim no fallback outcome for it.
      return unreachable(
        `${cause}; unregister fallback not attempted for a hung primary write`,
      );
    }
    const fallbackSliceMs = Math.min(budgetMs * FALLBACK_BUDGET_FRACTION, remainingMs());
    if (fallbackSliceMs <= 0) {
      return unreachable(`${cause}; teardown budget exhausted before unregister fallback`);
    }
    log("session shutdown write failed; trying local unregister fallback", {
      session_id: sessionId,
      agent_id: agentId,
      error: cause,
    });
    const fallbackController = new AbortController();
    try {
      await withDeadline(
        transport.unregisterSession(
          { sessionId },
          { signal: fallbackController.signal, timeoutMs: fallbackSliceMs },
        ),
        fallbackSliceMs,
        () => new TeardownDeadlineError("unregister fallback", fallbackSliceMs),
        () => fallbackController.abort(),
      );
      log("session locally unregistered (upstream status NOT attested offline)", {
        session_id: sessionId,
        agent_id: agentId,
      });
      return { kind: "local-unregister", sessionId, agentId, cause };
    } catch (unregisterErr) {
      return unreachable(`${cause}; unregister fallback also failed: ${errorText(unregisterErr)}`);
    }
  }
}
