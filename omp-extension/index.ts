// Together-code bridge extension entry point.
//
// On every `session_start` (initial start and after `/new`) this ensures
// the per-workspace daemon — adopting a healthy instance or spawning the
// built binary detached — and registers the current OMP session (real
// session id + mapped role) via the daemon's agent registry. The daemon
// outlives this process; exiting OMP never stops it.
import { defaultLogger } from "./src/daemon/launcher.js";
import {
  handleSessionStart,
  type RegistrationResult,
  type SessionBinding,
} from "./src/session/start.js";
import { TcAsk } from "./src/tools/ask.js";
import { registerTcTools } from "./src/tools/register.js";
import { TcTools } from "./src/tools/service.js";
import type { ExtensionAPILike } from "./src/types.js";

let activeBinding: SessionBinding | null = null;

/** The binding for the current session, for later tools. Null before start. */
export function getActiveBinding(): SessionBinding | null {
  return activeBinding;
}

/**
 * Session-bound ensure for later tools/jobs: re-ensures the daemon and
 * re-registers this session when the daemon was lost or replaced, then
 * returns the fresh registration. Throws when no session has started.
 */
export async function ensureActiveRegistration(): Promise<RegistrationResult> {
  if (activeBinding === null) {
    throw new Error("together-code: no active session binding (session_start has not run)");
  }
  return activeBinding.ensureRegistered();
}

export default function (pi: ExtensionAPILike): void {
  // Tools resolve the daemon through the session binding, so each call
  // re-ensures/registers the session before use (see SessionBinding).
  registerTcTools(
    pi,
    new TcTools(async () => {
      if (activeBinding === null) {
        throw new Error("together-code: no active session binding (session_start has not run)");
      }
      return activeBinding.getClient();
    }),
    new TcAsk(
      async () => {
        if (activeBinding === null) {
          throw new Error("together-code: no active session binding (session_start has not run)");
        }
        return activeBinding.getClient();
      },
      () =>
        activeBinding === null
          ? null
          : { sessionId: activeBinding.sessionId, role: activeBinding.role },
    ),
  );
  pi.on("session_start", async (_event, ctx) => {
    try {
      activeBinding = await handleSessionStart(ctx, { logger: defaultLogger });
      const reg = activeBinding.registration;
      ctx.ui?.notify?.(
        `together-code: daemon ready workspace=${reg?.workspaceId ?? "?"} role=${reg?.role ?? "?"}`,
        "info",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      defaultLogger("session_start ensure/register FAILED", {
        session_id: ctx.sessionManager.getSessionId(),
        agent_kind: ctx.agent.kind,
        error: message,
      });
      ctx.ui?.notify?.(`together-code: daemon ensure/register failed: ${message}`, "error");
      activeBinding = null;
    }
  });
}
