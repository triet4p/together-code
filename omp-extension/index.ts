// Together-code bridge extension entry point.
//
// On every `session_start` (initial start and after `/new`) this ensures
// the per-workspace daemon — adopting a healthy instance or spawning the
// built binary detached — and registers the current OMP session (real
// session id + mapped role) via the daemon's agent registry. The daemon
// outlives this process; exiting OMP never stops it.
//
// Runtime model (omp://extensions.md): child sessions reuse this
// factory but bind fresh APIs and registrations, while module-level
// variables stay SHARED across sessions. All per-session state is
// therefore held in records keyed by session id
// (`ctx.sessionManager.getSessionId()`): a child session's start or
// shutdown never touches the main session's binding or inbox job, and
// superseding/shutting down a main session stops only that session's
// job. Tool suppliers capture the owning factory invocation's holder.
import { defaultLogger } from "./src/daemon/launcher.js";
import { startInboxJob, type InboxJobHandle } from "./src/inbox/job.js";
import {
  createCoordinationContext,
  handleCompactionStatus,
  handleSessionBeforeCompact,
  noteTaskActivity,
  restoreFromSessionManager,
  retainedTaskId,
  type CoordinationContextState,
} from "./src/session/compaction.js";
import {
  startSessionHeartbeat,
  teardownSessionLifecycle,
  type SessionHeartbeatHandle,
} from "./src/session/lifecycle.js";
import {
  handleSessionStart,
  type RegistrationResult,
  type SessionBinding,
} from "./src/session/start.js";
import { TcAsk } from "./src/tools/ask.js";
import { registerTcTools } from "./src/tools/register.js";
import { TcTools } from "./src/tools/service.js";
import type { ExtensionAPILike, ExtensionContextLike } from "./src/types.js";

/** One session's bridge state, keyed by its OMP session id. */
export interface SessionRecord {
  sessionId: string;
  binding: SessionBinding;
  /** Inbox job for this session (main sessions only; null otherwise). */
  job: InboxJobHandle | null;
  /** Per-session heartbeat loop (every registered session; null after teardown). */
  lifecycle: SessionHeartbeatHandle | null;
  /** Retained coordination ids for this session (survives compaction). */
  coordination: CoordinationContextState;
}

/** Optional factory deps (OMP passes only `pi`; tests/harnesses may scale the beat). */
export interface ExtensionDeps {
  /** Per-session heartbeat interval override; default is the lifecycle cadence. */
  heartbeatIntervalMs?: number;
}

const sessions = new Map<string, SessionRecord>();

/** The record for `sessionId`, or null when that session has not started (or has shut down). */
export function getSessionRecord(sessionId: string): SessionRecord | null {
  return sessions.get(sessionId) ?? null;
}

/**
 * Session-bound ensure for later tools/jobs of one session: re-ensures
 * the daemon and re-registers that session when the daemon was lost
 * or replaced, then returns the fresh registration.
 */
export async function ensureSessionRegistration(
  sessionId: string,
): Promise<RegistrationResult> {
  const record = sessions.get(sessionId);
  if (record === undefined) {
    throw new Error(
      `together-code: no session record for ${JSON.stringify(sessionId)} (session_start has not run)`,
    );
  }
  return record.binding.ensureRegistered();
}

export default function (pi: ExtensionAPILike, deps: ExtensionDeps = {}): void {
  // This factory invocation is bound by OMP to one session lineage
  // (fresh pi per session; the factory is not re-invoked on an
  // in-process session switch — `session_switch` rebinds `own` to
  // the new session's record instead). The module-level map is
  // shared with child sessions, so `own` always names THIS lineage's
  // current record even though other sessions coexist in the map.
  const own: { record: SessionRecord | null } = { record: null };
  const ownBinding = (): SessionBinding => {
    if (own.record === null) {
      throw new Error(
        "together-code: no active session binding (session_start has not run for this session)",
      );
    }
    return own.record.binding;
  };
  // Tools resolve the daemon through the OWNING session's binding, so
  // each call re-ensures/registers that session before use and a
  // child session's lifecycle cannot break the main session's tools.
  // Successful task touches retain that task as this session's active
  // coordination context, and omitted-id calls default to it (explicit
  // ids always win; see registerTcTools).
  registerTcTools(
    pi,
    new TcTools(async () => ownBinding().getClient(), {
      onTaskActivity: (activity) => {
        if (own.record !== null) noteTaskActivity(own.record.coordination, activity);
      },
    }),
    new TcAsk(
      async () => ownBinding().getClient(),
      () =>
        own.record === null
          ? null
          : { sessionId: own.record.binding.sessionId, role: own.record.binding.role },
    ),
    {
      defaultTaskId: () =>
        own.record === null ? undefined : retainedTaskId(own.record.coordination),
    },
  );
  // Compaction handling is bound to the OWNING session's record: a
  // compaction event for another session (or before session_start) is
  // ignored here, so retained ids can never cross session boundaries.
  const ownRecordFor = (ctxSessionId: string): SessionRecord | null =>
    own.record !== null && own.record.sessionId === ctxSessionId ? own.record : null;
  pi.on("session_before_compact", (event, ctx) => {
    const record = ownRecordFor(ctx.sessionManager.getSessionId());
    if (record === null) return;
    handleSessionBeforeCompact(record.coordination, event, {
      appendEntry:
        pi.appendEntry === undefined
          ? undefined
          : (customType, data) => pi.appendEntry?.(customType, data),
      logger: defaultLogger,
    });
  });
  // Status-only: observe and log locally. Never wakes the model, never
  // re-registers, never calls the daemon.
  pi.on("auto_compaction_start", (event, ctx) => {
    const record = ownRecordFor(ctx.sessionManager.getSessionId());
    if (record !== null) handleCompactionStatus(record.coordination, event, defaultLogger);
  });
  pi.on("auto_compaction_end", (event, ctx) => {
    const record = ownRecordFor(ctx.sessionManager.getSessionId());
    if (record !== null) handleCompactionStatus(record.coordination, event, defaultLogger);
  });
  pi.on("manual_compaction_start", (event, ctx) => {
    const record = ownRecordFor(ctx.sessionManager.getSessionId());
    if (record !== null) handleCompactionStatus(record.coordination, event, defaultLogger);
  });
  pi.on("manual_compaction_end", (event, ctx) => {
    const record = ownRecordFor(ctx.sessionManager.getSessionId());
    if (record !== null) handleCompactionStatus(record.coordination, event, defaultLogger);
  });
  // Bind/start work is serialized per factory invocation: a rapid
  // start+switch sequence settles binds in event order and only the
  // final session stays live.
  let bindChain: Promise<void> = Promise.resolve();
  const enqueueBind = (run: () => Promise<void>): Promise<void> => {
    const next = bindChain.then(run, run);
    bindChain = next.catch(() => undefined);
    return next;
  };

  const bindCurrentSession = async (ctx: ExtensionContextLike): Promise<void> => {
    const sessionId = ctx.sessionManager.getSessionId();
    try {
      const binding = await handleSessionStart(ctx, { logger: defaultLogger });
      // Same-session restart: drain only that session's previous
      // heartbeat + job. No offline write — the identity lives on
      // under the new binding (an offline write would race the
      // just-completed re-registration back to offline), and the
      // new record below starts exactly one fresh loop each.
      const previous = sessions.get(sessionId);
      if (previous !== undefined) {
        previous.binding.cancelPendingRegistration();
        await teardownSessionLifecycle({
          sessionId,
          agentId: previous.binding.agentId(),
          lifecycle: previous.lifecycle,
          inboxJob: previous.job,
          transport: null,
          sendOffline: false,
          logger: defaultLogger,
        });
      }
      const coordination = createCoordinationContext(
        sessionId,
        binding.registration?.workspaceId ?? null,
      );
      // Same-session restart: the identity lives on, so carry the prior
      // record's retained ids into the successor when the workspace
      // still matches (or is not yet known on either side).
      if (
        previous !== undefined &&
        (coordination.workspaceId === null ||
          previous.coordination.workspaceId === null ||
          previous.coordination.workspaceId === coordination.workspaceId)
      ) {
        coordination.taskId = previous.coordination.taskId;
        coordination.planId = previous.coordination.planId;
        coordination.workspaceId ??= previous.coordination.workspaceId;
      }
      const record: SessionRecord = {
        sessionId,
        binding,
        job: null,
        lifecycle: null,
        coordination,
      };
      sessions.set(sessionId, record);
      own.record = record;
      // Resume/restart restore: adopt the ids snapshot persisted through
      // the custom-entry surface when the host exposes an entry listing.
      restoreFromSessionManager(record.coordination, ctx.sessionManager);
      if (binding.role === "main") {
        // Supersession inside this process: a new main tears down
        // other mains only (their heartbeat + job drained, their
        // identity recorded offline) — child records are untouched.
        for (const [otherId, other] of [...sessions]) {
          if (
            otherId !== sessionId &&
            other.binding.role === "main" &&
            (other.job !== null || other.lifecycle !== null)
          ) {
            other.binding.cancelPendingRegistration();
            await teardownSessionLifecycle({
              sessionId: otherId,
              agentId: other.binding.agentId(),
              lifecycle: other.lifecycle,
              inboxJob: other.job,
              transport: other.binding.cachedClient(),
              sendOffline: true,
              logger: defaultLogger,
            });
            other.job = null;
            other.lifecycle = null;
          }
        }
      }
      // Every registered session beats its own row (main and
      // subagent alike); the loop rechecks that this record is
      // still the live one before each beat.
      record.lifecycle = startSessionHeartbeat(binding, {
        ...(deps.heartbeatIntervalMs === undefined
          ? {}
          : { intervalMs: deps.heartbeatIntervalMs }),
        isCurrent: () => sessions.get(sessionId) === record,
        logger: defaultLogger,
      });
      // Main-only inbox forwarding (double-gated inside startInboxJob
      // on ctx.agent.kind + binding role; the loop rechecks the
      // OWNING session's record before every forward). Subagent
      // sessions never start a job and never disturb the main job.
      record.job = startInboxJob(ctx, pi, binding, {
        isCurrentMain: () => {
          const current = sessions.get(sessionId);
          return (
            current === record &&
            current.binding === binding &&
            ctx.agent.kind === "main" &&
            ctx.sessionManager.getSessionId() === sessionId
          );
        },
        logger: defaultLogger,
      });
      const reg = binding.registration;
      ctx.ui?.notify?.(
        `together-code: daemon ready workspace=${reg?.workspaceId ?? "?"} role=${reg?.role ?? "?"}`,
        "info",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      defaultLogger("session_start ensure/register FAILED", {
        session_id: sessionId,
        agent_kind: ctx.agent.kind,
        error: message,
      });
      ctx.ui?.notify?.(`together-code: daemon ensure/register failed: ${message}`, "error");
      // Drop only this session's failed record; other sessions keep theirs.
      if (own.record !== null && own.record.sessionId === sessionId) {
        const failed = own.record;
        sessions.delete(sessionId);
        own.record = null;
        failed.binding.cancelPendingRegistration();
        await teardownSessionLifecycle({
          sessionId,
          agentId: failed.binding.agentId(),
          lifecycle: failed.lifecycle,
          inboxJob: failed.job,
          transport: null,
          sendOffline: false,
          logger: defaultLogger,
        });
      }
    }
  };

  const handleSessionSwitch = async (
    event: { reason?: string },
    ctx: ExtensionContextLike,
  ): Promise<void> => {
    const targetId = ctx.sessionManager.getSessionId();
    const existing = sessions.get(targetId);
    if (own.record?.sessionId === targetId) {
      defaultLogger("session_switch ignored: target is already the bound session", {
        session_id: targetId,
        reason: event.reason ?? null,
      });
      return;
    }
    if (existing !== undefined && existing !== own.record) {
      // Another factory invocation already bound this session (e.g. a
      // cross-session event delivery); never steal its record.
      defaultLogger("session_switch ignored: target session already bound elsewhere", {
        session_id: targetId,
        reason: event.reason ?? null,
      });
      return;
    }
    if (ctx.sessionManager.getSessionId() !== targetId) {
      // A later switch superseded this one before the bind ran; the
      // queued handler for the final session performs the bind.
      defaultLogger("session_switch superseded before bind; skipping intermediate session", {
        session_id: targetId,
        reason: event.reason ?? null,
      });
      return;
    }
    const old = own.record;
    defaultLogger("session_switch observed; rebinding to new session", {
      from_session_id: old?.sessionId ?? null,
      session_id: targetId,
      reason: event.reason ?? null,
    });
    await bindCurrentSession(ctx);
    if (old === null || old.sessionId === targetId) return;
    if (sessions.get(old.sessionId) !== old) return;
    // The departed session gets no further beats/forwards. When the
    // new session is main, bindCurrentSession's supersession pass
    // already drained it (handles nulled, offline written); for other
    // kind transitions drain it here, under the same lifecycle
    // teardown budget discipline. Either way the stale record leaves
    // the map so identity rechecks fail at once.
    const alreadyDrained = old.lifecycle === null && old.job === null;
    sessions.delete(old.sessionId);
    old.binding.cancelPendingRegistration();
    await teardownSessionLifecycle({
      sessionId: old.sessionId,
      agentId: old.binding.agentId(),
      lifecycle: old.lifecycle,
      inboxJob: old.job,
      transport: old.binding.cachedClient(),
      sendOffline: !alreadyDrained,
      logger: defaultLogger,
    });
  };

  pi.on("session_start", async (_event, ctx) =>
    enqueueBind(() => bindCurrentSession(ctx)),
  );
  // Ordering only: `session_before_switch` is cancelable and the
  // switch may still be vetoed, so nothing is torn down or bound
  // here; `session_switch` (already committed) performs the rebind.
  pi.on("session_before_switch", (event, ctx) => {
    defaultLogger("session_before_switch observed; awaiting committed switch", {
      session_id: ctx.sessionManager.getSessionId(),
      reason: event.reason ?? null,
    });
  });
  pi.on("session_switch", async (event, ctx) =>
    enqueueBind(() => handleSessionSwitch(event, ctx)),
  );
  pi.on("session_shutdown", async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const record = sessions.get(sessionId);
    if (own.record?.sessionId === sessionId) {
      own.record = null;
    }
    if (record === undefined) {
      return;
    }
    // Remove the record first so identity rechecks fail at once
    // (no post-disposal forward/beat), then drain this session's
    // loops and record its clean shutdown explicitly offline.
    // A record whose handles were already drained by supersession
    // gets no second offline write.
    sessions.delete(sessionId);
    const alreadyDrained = record.lifecycle === null && record.job === null;
    // A pending registration retry must not outlive the session:
    // cancel it before draining the loops below.
    record.binding.cancelPendingRegistration();
    await teardownSessionLifecycle({
      sessionId,
      agentId: record.binding.agentId(),
      lifecycle: record.lifecycle,
      inboxJob: record.job,
      transport: record.binding.cachedClient(),
      sendOffline: !alreadyDrained,
      logger: defaultLogger,
    });
  });
}
