// Inbox forwarding job: process-side long-poll loop that forwards
// external inbox messages to the current main session.
//
// Delivery contract (daemon, `daemon/internal/transport/handlers.go`,
// `daemon/internal/delivery/`):
//   - POST /messages/poll {session_id, timeout_ms?} holds (~25s by
//     default) and returns ordered {seq,event_id,kind,payload}
//     envelopes, or empty `timed_out`. Only the registered main
//     session receives content; others wait out the hold empty.
//   - The queue carries every table's changes (inbox, tasks, agents,
//     questions, events), so the receiver filters actionable inbox
//     deliveries itself: kind `inbox:<insert|update>`, payload row
//     with status `pending` and non-empty `message` text, targeted
//     at this session when a target is present. Everything else
//     (task/agent/question/status changes, inbox deletes, delivered
//     or acked rows) is skipped WITHOUT forward or ack.
//   - POST /messages/ack {event_id} follows a successful handoff
//     only. The daemon persists the inbox ack before marking its
//     queue item acked; a persistence failure answers 502 and leaves
//     the item eligible for redelivery (at-least-once).
//
// Injection is exclusively `pi.sendUserMessage(text,
// {attribution:"agent"})` — the only OMP injection path used here.
// No LLM-side polling exists: this loop runs in the extension
// process and wakes the session only by forwarding a message.
//
// Honest boundary: per-receiver dedup remembers handed-off event_ids
// in this live process BEFORE the ack is attempted, so an ack 502
// redelivers to ack-retry without re-injecting. A crash between
// handoff and ack loses that memory: the next receiver re-injects.
// Delivery is therefore at-least-once, never exactly-once across
// receiver loss. The dedup set is bounded (FIFO eviction); the
// daemon's persisted ack state is the primary guard — an evicted
// event_id can only re-forward if the daemon redelivers it, which
// it never does once acked.

import {
  isAbortError,
  type AckMessageResponse,
  type MessageEnvelope,
  type PollMessagesResponse,
} from "../daemon/client.js";
import type { ExtensionAPILike, ExtensionContextLike } from "../types.js";

/** Transport surface the loop needs (DaemonClient satisfies it). */
export interface InboxTransportLike {
  pollMessages(
    input: { sessionId: string; timeoutMs?: number },
    opts?: { signal?: AbortSignal },
  ): Promise<PollMessagesResponse>;
  ackMessage(
    eventId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<AckMessageResponse>;
}

export interface InboxLoopStats {
  polls: number;
  forwarded: number;
  acked: number;
  ackOnlyRetries: number;
  skippedNonActionable: number;
  forwardFailures: number;
  ackFailures: number;
  transportFailures: number;
}

export interface InboxLoopDeps {
  /**
   * Resolve the transport for each poll iteration. Production passes
   * the T1 session binding's `getClient()`, which re-ensures the
   * daemon and re-registers this session after daemon loss — the
   * reconnect/rebind path. Called fresh every iteration so a
   * replaced daemon is picked up, never a stale client.
   */
  getTransport: () => Promise<InboxTransportLike>;
  /** Current session id to poll with; read fresh every iteration. */
  getSessionId: () => string;
  /**
   * Immediately-before-forward recheck: still the current main
   * session (same binding, same session id, kind `main`). Production
   * implements this over the live binding/context. When it turns
   * false the loop stops instead of forwarding under a stale
   * identity; the next `session_start` owns starting a new job.
   */
  isCurrentMain: () => boolean;
  /** The sole injection: `pi.sendUserMessage(text, {attribution:"agent"})`. */
  forward: (text: string) => Promise<void>;
  signal: AbortSignal;
  /** Optional shortened long-poll hold passed to the daemon. */
  pollTimeoutMs?: number;
  /** Failure backoff between polls; default 1000ms. */
  retryDelayMs?: number;
  /** Bounded handed-off memory; default 512, FIFO eviction. */
  dedupCapacity?: number;
  /** Test/harness seam: stop after this many polls. Default unbounded. */
  maxPolls?: number;
  logger?: (message: string, fields?: Record<string, unknown>) => void;
}

const DEFAULT_DEDUP_CAPACITY = 512;
const DEFAULT_RETRY_DELAY_MS = 1000;

/**
 * The actionable message text of an envelope for `sessionId`, or
 * null when the envelope must be skipped (no forward, no ack):
 * non-inbox kinds, inbox deletes, non-pending rows, missing/blank
 * message text, and rows targeted at a different agent/session.
 * Target fields are optional on the row: absent means unaddressed,
 * present must match this session (agent_id defaults to session_id
 * at daemon registration). Returned text is the row's message
 * verbatim — never trimmed or rewritten.
 */
export function actionableInboxMessage(
  env: MessageEnvelope,
  sessionId: string,
): string | null {
  if (!env.kind.startsWith("inbox:")) return null;
  if (env.kind === "inbox:delete") return null;
  const payload = env.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const row = payload as Record<string, unknown>;
  if (row["status"] !== "pending") return null;
  const message = row["message"];
  if (typeof message !== "string" || message.trim() === "") return null;
  const targetAgent = row["target_agent_id"];
  if (typeof targetAgent === "string" && targetAgent !== "" && targetAgent !== sessionId) {
    return null;
  }
  const targetSession = row["target_session_id"];
  if (
    typeof targetSession === "string" &&
    targetSession !== "" &&
    targetSession !== sessionId
  ) {
    return null;
  }
  return message;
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The shared poll/forward/ack loop. Runs until `signal` aborts, the
 * main-identity recheck fails, or `maxPolls` is reached. Transport
 * failures back off and re-resolve the transport (rebind) next
 * iteration; they never forward under a stale session id.
 */
export async function runInboxLoop(deps: InboxLoopDeps): Promise<InboxLoopStats> {
  const stats: InboxLoopStats = {
    polls: 0,
    forwarded: 0,
    acked: 0,
    ackOnlyRetries: 0,
    skippedNonActionable: 0,
    forwardFailures: 0,
    ackFailures: 0,
    transportFailures: 0,
  };
  const log = deps.logger ?? ((): void => undefined);
  const retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const dedupCapacity = Math.max(1, deps.dedupCapacity ?? DEFAULT_DEDUP_CAPACITY);
  const maxPolls = deps.maxPolls ?? Number.POSITIVE_INFINITY;
  // Handed-off event_ids in handoff order (FIFO eviction at capacity).
  const handedOff: string[] = [];
  const handedOffSet = new Set<string>();
  const rememberHandedOff = (eventId: string): void => {
    if (handedOffSet.has(eventId)) return;
    handedOffSet.add(eventId);
    handedOff.push(eventId);
    while (handedOff.length > dedupCapacity) {
      const evicted = handedOff.shift();
      if (evicted !== undefined) handedOffSet.delete(evicted);
    }
  };

  const ackOnce = async (
    transport: InboxTransportLike,
    eventId: string,
  ): Promise<boolean> => {
    try {
      await transport.ackMessage(eventId, { signal: deps.signal });
      stats.acked++;
      return true;
    } catch (err) {
      if (isAbortError(err) || deps.signal.aborted) return false;
      // 502 (daemon ack persistence failed) and transport errors both
      // leave the item retry-eligible daemon-side; the handed-off
      // record above makes the redelivery an ack-only retry.
      stats.ackFailures++;
      log("inbox ack failed; will retry on redelivery without re-injecting", {
        event_id: eventId,
        error: errorText(err),
      });
      return false;
    }
  };

  while (!deps.signal.aborted && stats.polls < maxPolls) {
    if (!deps.isCurrentMain()) {
      log("inbox loop stopped: session is no longer the current main");
      break;
    }
    const sessionId = deps.getSessionId();
    if (sessionId === "") {
      await abortableSleep(retryDelayMs, deps.signal);
      continue;
    }
    let transport: InboxTransportLike;
    try {
      transport = await deps.getTransport();
    } catch (err) {
      if (deps.signal.aborted) break;
      stats.transportFailures++;
      log("inbox transport resolve failed; will rebind and retry", {
        error: errorText(err),
      });
      await abortableSleep(retryDelayMs, deps.signal);
      continue;
    }
    if (deps.signal.aborted) break;
    let poll: PollMessagesResponse;
    try {
      stats.polls++;
      poll = await transport.pollMessages(
        deps.pollTimeoutMs === undefined
          ? { sessionId }
          : { sessionId, timeoutMs: deps.pollTimeoutMs },
        { signal: deps.signal },
      );
    } catch (err) {
      if (isAbortError(err) || deps.signal.aborted) break;
      stats.transportFailures++;
      log("inbox poll failed; will rebind and retry", { error: errorText(err) });
      await abortableSleep(retryDelayMs, deps.signal);
      continue;
    }
    // Daemon delivers in seq order; sort defensively so processing
    // order never depends on transport batching quirks.
    const envelopes = [...poll.messages].sort((a, b) => a.seq - b.seq);
    let identityLost = false;
    for (const env of envelopes) {
      if (deps.signal.aborted) break;
      const text = actionableInboxMessage(env, sessionId);
      if (text === null) {
        stats.skippedNonActionable++;
        continue;
      }
      if (handedOffSet.has(env.event_id)) {
        // Already handed off by this live receiver: retry the ack
        // only, never re-inject.
        stats.ackOnlyRetries++;
        await ackOnce(transport, env.event_id);
        continue;
      }
      // Recheck identity immediately before forwarding: supersession
      // or a `/new` since the poll started must not forward content
      // under the stale identity. (Cross-process supersession while
      // a poll is held is a known daemon-side window — see README /
      // evidence AMEND; this local recheck covers in-process change.)
      if (!deps.isCurrentMain() || deps.getSessionId() !== sessionId) {
        log("inbox forward suppressed: main identity changed mid-batch", {
          event_id: env.event_id,
        });
        identityLost = true;
        break;
      }
      try {
        await deps.forward(text);
      } catch (err) {
        if (deps.signal.aborted) break;
        // Not handed off: no ack, no dedup record. The daemon
        // redelivers after its ack timeout and forwarding retries.
        stats.forwardFailures++;
        log("inbox forward failed; leaving unacked for redelivery", {
          event_id: env.event_id,
          error: errorText(err),
        });
        continue;
      }
      stats.forwarded++;
      // Record the handoff BEFORE acking so an ack failure can
      // never cause a re-injection by this receiver.
      rememberHandedOff(env.event_id);
      await ackOnce(transport, env.event_id);
    }
    if (identityLost) break;
  }
  return stats;
}

export interface InboxJobHandle {
  /** Async-job id when started via `ctx.startAsyncJob`, else null. */
  jobId: string | null;
  /** True when the host provided `ctx.startAsyncJob`. */
  viaAsyncJob: boolean;
  /** Abort the loop promptly (also cancels the async job when present). */
  cancel: () => void;
  /** Settles with loop stats when the loop exits. */
  done: Promise<InboxLoopStats>;
}

/** Minimal binding surface the job needs from the T1 session binding. */
export interface InboxBindingLike {
  sessionId: string;
  role: string;
  getClient: () => Promise<InboxTransportLike>;
}

export interface StartInboxJobDeps {
  isCurrentMain: () => boolean;
  pollTimeoutMs?: number;
  retryDelayMs?: number;
  dedupCapacity?: number;
  maxPolls?: number;
  logger?: (message: string, fields?: Record<string, unknown>) => void;
}

function statsSummary(stats: InboxLoopStats): string {
  return (
    `inbox job stopped: polls=${stats.polls} forwarded=${stats.forwarded} ` +
    `acked=${stats.acked} skipped=${stats.skippedNonActionable} ` +
    `ackFailures=${stats.ackFailures} forwardFailures=${stats.forwardFailures}`
  );
}

/**
 * Start the inbox job for a main session, or return null without
 * polling when the gates fail:
 *   1. `ctx.agent.kind === "main"` AND binding role is `main`
 *      (subagent/unknown sessions never start, never poll);
 *   2. `pi.sendUserMessage` exists (an injection path must exist
 *      before any poll can be honored).
 * The loop itself rechecks `isCurrentMain` immediately before every
 * forward. Starts via the real `ctx.startAsyncJob` whenever the host
 * provides it (omp 19.8.3 does, when the session has a job manager —
 * see `src/types.ts` header); only when it is absent at runtime does
 * the identical loop run process-side under a local AbortController.
 * Cancellation semantics are the same on both paths.
 */
export function startInboxJob(
  ctx: ExtensionContextLike,
  pi: ExtensionAPILike,
  binding: InboxBindingLike,
  deps: StartInboxJobDeps,
): InboxJobHandle | null {
  const log = deps.logger ?? ((): void => undefined);
  if (ctx.agent.kind !== "main" || binding.role !== "main") {
    log("inbox job not started: session is not main", {
      agent_kind: ctx.agent.kind,
      role: binding.role,
    });
    return null;
  }
  if (typeof pi.sendUserMessage !== "function") {
    log("inbox job not started: pi.sendUserMessage unavailable (no injection path)");
    return null;
  }
  const sendUserMessage = pi.sendUserMessage;
  const controller = new AbortController();
  const loopDeps = (signal: AbortSignal): InboxLoopDeps => ({
    getTransport: () => binding.getClient(),
    getSessionId: () => binding.sessionId,
    isCurrentMain: deps.isCurrentMain,
    forward: (text) => sendUserMessage(text, { attribution: "agent" }),
    signal,
    ...(deps.pollTimeoutMs === undefined ? {} : { pollTimeoutMs: deps.pollTimeoutMs }),
    ...(deps.retryDelayMs === undefined ? {} : { retryDelayMs: deps.retryDelayMs }),
    ...(deps.dedupCapacity === undefined ? {} : { dedupCapacity: deps.dedupCapacity }),
    ...(deps.maxPolls === undefined ? {} : { maxPolls: deps.maxPolls }),
    logger: log,
  });

  if (typeof ctx.startAsyncJob === "function") {
    const settle = Promise.withResolvers<InboxLoopStats>();
    let jobId: string | null = null;
    try {
      jobId = ctx.startAsyncJob(
        "together-code inbox",
        async ({ signal, reportProgress }) => {
          // Link the job's own signal (session end / job cancel) into ours.
          const onAbort = (): void => controller.abort();
          if (signal.aborted) controller.abort();
          else signal.addEventListener("abort", onAbort, { once: true });
          try {
            const stats = await runInboxLoop(loopDeps(controller.signal));
            settle.resolve(stats);
            reportProgress(statsSummary(stats));
            return statsSummary(stats);
          } catch (err) {
            settle.reject(err instanceof Error ? err : new Error(String(err)));
            throw err;
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        },
        { intent: "Forward external inbox messages to this main session" },
      );
    } catch (err) {
      // e.g. host job limit reached: fall through to the process-side
      // loop below so delivery still happens; log the degradation.
      log("inbox startAsyncJob failed; running process-side loop", {
        error: errorText(err),
      });
      settle.reject(new Error("inbox async job start failed"));
      jobId = null;
    }
    if (jobId !== null) {
      const startedJobId = jobId;
      return {
        jobId: startedJobId,
        viaAsyncJob: true,
        cancel: () => {
          try {
            ctx.cancelAsyncJob?.(startedJobId);
          } finally {
            controller.abort();
          }
        },
        done: settle.promise,
      };
    }
    // startAsyncJob refused: settle.promise above is rejected and
    // discarded; the process-side loop below owns completion now.
    settle.promise.catch(() => undefined);
  }

  const done = runInboxLoop(loopDeps(controller.signal)).catch((err: unknown) => {
    log("inbox loop exited with error", { error: errorText(err) });
    return {
      polls: 0,
      forwarded: 0,
      acked: 0,
      ackOnlyRetries: 0,
      skippedNonActionable: 0,
      forwardFailures: 0,
      ackFailures: 0,
      transportFailures: 0,
    } satisfies InboxLoopStats;
  });
  return {
    jobId: null,
    viaAsyncJob: false,
    cancel: () => controller.abort(),
    done,
  };
}
