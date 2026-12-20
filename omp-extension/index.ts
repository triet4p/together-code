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
  handleSessionStart,
  type RegistrationResult,
  type SessionBinding,
} from "./src/session/start.js";
import { TcAsk } from "./src/tools/ask.js";
import { registerTcTools } from "./src/tools/register.js";
import { TcTools } from "./src/tools/service.js";
import type { ExtensionAPILike } from "./src/types.js";

/** One session's bridge state, keyed by its OMP session id. */
export interface SessionRecord {
  sessionId: string;
  binding: SessionBinding;
  /** Inbox job for this session (main sessions only; null otherwise). */
  job: InboxJobHandle | null;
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

export default function (pi: ExtensionAPILike): void {
  // This factory invocation is bound by OMP to one session (fresh pi
  // per session), so `own` always names the owning session's record
  // even though the module-level map is shared with child sessions.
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
  registerTcTools(
    pi,
    new TcTools(async () => ownBinding().getClient()),
    new TcAsk(
      async () => ownBinding().getClient(),
      () =>
        own.record === null
          ? null
          : { sessionId: own.record.binding.sessionId, role: own.record.binding.role },
    ),
  );
  pi.on("session_start", async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    try {
      const binding = await handleSessionStart(ctx, { logger: defaultLogger });
      // Same-session restart: stop only that session's previous job.
      sessions.get(sessionId)?.job?.cancel();
      const record: SessionRecord = { sessionId, binding, job: null };
      sessions.set(sessionId, record);
      own.record = record;
      if (binding.role === "main") {
        // Supersession inside this process: a new main stops other
        // mains' jobs (only theirs — child records are untouched).
        for (const [otherId, other] of sessions) {
          if (otherId !== sessionId && other.binding.role === "main" && other.job !== null) {
            other.job.cancel();
            other.job = null;
          }
        }
      }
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
        own.record.job?.cancel();
        sessions.delete(sessionId);
        own.record = null;
      }
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    // Stop only the shutting-down session's job and record.
    const record = sessions.get(sessionId);
    if (record !== undefined) {
      record.job?.cancel();
      sessions.delete(sessionId);
    }
    if (own.record?.sessionId === sessionId) {
      own.record = null;
    }
  });
}
