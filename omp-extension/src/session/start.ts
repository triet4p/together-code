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
import { ensureDaemon, type DaemonConnection, type EnsureOptions, type Logger } from "../daemon/launcher.js";
import type { AgentRow, DaemonClient } from "../daemon/client.js";
import type { ExtensionContextLike } from "../types.js";

export type DaemonRole = "main" | "subagent";

/** OMP agent kind → daemon role: only `main` maps to `main`; `sub` → `subagent`. */
export function mapAgentRole(kind: string): DaemonRole {
  if (kind === "main") return "main";
  if (kind === "sub") return "subagent";
  throw new Error(`unknown OMP agent kind: ${JSON.stringify(kind)} (expected "main" or "sub")`);
}

export type RegistrationStage = "agent-register" | "session-register";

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
}

export class SessionBinding {
  readonly workspaceDir: string;
  readonly sessionId: string;
  readonly role: DaemonRole;
  private readonly ensureOpts: EnsureOptions;
  private readonly logger: Logger | undefined;
  private connection: DaemonConnection | null = null;
  registration: RegistrationResult | null = null;

  constructor(opts: SessionBindingOptions) {
    this.workspaceDir = opts.workspaceDir;
    this.sessionId = opts.sessionId;
    this.role = opts.role;
    this.ensureOpts = opts.ensure ?? {};
    this.logger = opts.logger;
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

  private async registerOn(conn: DaemonConnection): Promise<RegistrationResult> {
    let agentRow: AgentRow;
    try {
      agentRow = await conn.client.registerAgent({
        sessionId: this.sessionId,
        role: this.role,
        workspaceId: conn.workspaceId,
      });
    } catch (err) {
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
      await conn.client.registerSession({ sessionId: this.sessionId, role: this.role });
    } catch (err) {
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
  });
  await binding.ensureRegistered();
  return binding;
}
