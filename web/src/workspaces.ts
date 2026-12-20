import {
  probeAuthorizedWorkspaces,
  type DataClientLike,
  type GuardedResult,
  type WorkspaceRef,
} from "./session";

// Workspace selection + agent health over the owner-authenticated client.
//
// Selection is keyed by workspace ID everywhere (picker options, storage,
// queries); `display_name` is display text only and may repeat across
// workspaces. The persisted selection is validated against the visible
// (RLS-probed) workspace list on every sync: a stored ID that is not
// visible is never rendered and falls back to the first visible workspace.
//
// Freshness rule (also documented in web/README.md): the persisted agent
// `status` is shown verbatim, except for one local derivation. The OMP
// extension beats a heartbeat per registered session every 10s, stamping
// that session's own `agents` row — those per-session beats are what drive
// `last_heartbeat_at`. The daemon's own workspace heartbeat (15s default)
// is entrypoint-level liveness for at most one configured agent identity:
// it is NOT per-session agent liveness, it never beats the rows the
// extension registers, and it is not the cadence this rule uses. So an
// `online` row whose
// heartbeat is older than 30s (three missed beats) is labeled locally as
// derived-stale. At 30s or younger it is live. Persisted `offline`,
// `stale`, and `attention_needed` are always shown as-is, regardless of
// heartbeat age. This module only reads; it never writes agent rows.

export const SELECTED_WORKSPACE_STORAGE_KEY = "together-code:selected-workspace-id";

/** Three missed 10s extension beats. */
export const STALE_THRESHOLD_MS = 30_000;

/** How often displayed ages are recomputed locally (no refetch). */
export const AGENT_TICK_MS = 5_000;

const AGENT_COLUMNS = "agent_id,role,status,last_heartbeat_at";

export interface AgentHealthRow {
  agentId: string;
  role: string;
  /** Persisted status, verbatim from the `agents` row. */
  status: string;
  lastHeartbeatAt: string | null;
}

export type EffectiveHealth =
  | "live"
  | "derived-stale"
  | "offline"
  | "stale"
  | "attention_needed"
  | string;

export interface DerivedHealth {
  persistedStatus: string;
  effective: EffectiveHealth;
  label: string;
  /** True only for the locally derived stale label over an `online` row. */
  isDerived: boolean;
  ageMs: number | null;
}

export function parseHeartbeatMs(lastHeartbeatAt: string | null): number | null {
  if (lastHeartbeatAt === null) {
    return null;
  }
  const ms = Date.parse(lastHeartbeatAt);
  return Number.isNaN(ms) ? null : ms;
}

/** Applies the freshness rule above to one persisted agent row. */
export function deriveAgentHealth(agent: AgentHealthRow, nowMs: number): DerivedHealth {
  const heartbeatMs = parseHeartbeatMs(agent.lastHeartbeatAt);
  const ageMs = heartbeatMs === null ? null : Math.max(0, nowMs - heartbeatMs);
  if (agent.status !== "online") {
    return {
      persistedStatus: agent.status,
      effective: agent.status,
      label: labelForPersisted(agent.status),
      isDerived: false,
      ageMs,
    };
  }
  if (ageMs === null || ageMs > STALE_THRESHOLD_MS) {
    return {
      persistedStatus: agent.status,
      effective: "derived-stale",
      label: "Stale (derived)",
      isDerived: true,
      ageMs,
    };
  }
  return {
    persistedStatus: agent.status,
    effective: "live",
    label: "Live",
    isDerived: false,
    ageMs,
  };
}

function labelForPersisted(status: string): string {
  switch (status) {
    case "offline":
      return "Offline";
    case "stale":
      return "Stale";
    case "attention_needed":
      return "Attention needed";
    case "online":
      return "Live";
    default:
      return status;
  }
}

/** Short human age for a heartbeat timestamp; "never" when absent/unparsable. */
export function formatRelativeAge(lastHeartbeatAt: string | null, nowMs: number): string {
  const heartbeatMs = parseHeartbeatMs(lastHeartbeatAt);
  if (heartbeatMs === null) {
    return "never";
  }
  const ageMs = Math.max(0, nowMs - heartbeatMs);
  if (ageMs < 5_000) {
    return "just now";
  }
  if (ageMs < 60_000) {
    return `${Math.floor(ageMs / 1_000)}s ago`;
  }
  if (ageMs < 3_600_000) {
    return `${Math.floor(ageMs / 60_000)}m ago`;
  }
  if (ageMs < 86_400_000) {
    return `${Math.floor(ageMs / 3_600_000)}h ago`;
  }
  return `${Math.floor(ageMs / 86_400_000)}d ago`;
}

export function shortIdSuffix(id: string): string {
  return `…${id.slice(-4)}`;
}

/**
 * Picker label for a workspace. Duplicate display names (including several
 * nameless rows, which fall back to their ID) get a short ID suffix so the
 * entries stay distinguishable; the option value is always the full ID.
 */
export function workspacePickerLabel(
  workspace: WorkspaceRef,
  all: readonly WorkspaceRef[],
): string {
  const name = workspace.displayName ?? workspace.id;
  const duplicates = all.filter(
    (candidate) => (candidate.displayName ?? candidate.id) === name,
  ).length;
  return duplicates > 1 ? `${name} ${shortIdSuffix(workspace.id)}` : name;
}

/** Visible workspaces for the signed-in owner (RLS enforces membership). */
export function listWorkspaces(
  client: DataClientLike,
): Promise<{ workspaces: WorkspaceRef[]; error: string | null }> {
  return probeAuthorizedWorkspaces(client);
}

export interface AgentsQueryLike
  extends PromiseLike<{ data: unknown; error: { message: string } | null }> {
  select(columns: string): AgentsQueryLike;
  eq(column: string, value: string): AgentsQueryLike;
  order(column: string, options?: { ascending?: boolean }): AgentsQueryLike;
}

export interface AgentsClientLike {
  from(table: string): AgentsQueryLike;
}

/** Read-only fetch of one workspace's agents. Never writes. */
export async function fetchAgents(
  client: AgentsClientLike,
  workspaceId: string,
): Promise<{ agents: AgentHealthRow[]; error: string | null }> {
  const { data, error } = await client
    .from("agents")
    .select(AGENT_COLUMNS)
    .eq("workspace_id", workspaceId)
    .order("agent_id", { ascending: true });
  if (error !== null) {
    return { agents: [], error: error.message };
  }
  if (!Array.isArray(data)) {
    return { agents: [], error: "Unexpected agent response." };
  }
  const agents: AgentHealthRow[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) {
      continue;
    }
    const record = row as Record<string, unknown>;
    if (typeof record["agent_id"] !== "string") {
      continue;
    }
    agents.push({
      agentId: record["agent_id"],
      role: typeof record["role"] === "string" ? record["role"] : "",
      status: typeof record["status"] === "string" ? record["status"] : "offline",
      lastHeartbeatAt:
        typeof record["last_heartbeat_at"] === "string" ? record["last_heartbeat_at"] : null,
    });
  }
  agents.sort((a, b) => {
    const rank = (row: AgentHealthRow) => (row.role === "main" ? 0 : 1);
    return rank(a) - rank(b) || a.agentId.localeCompare(b.agentId);
  });
  return { agents, error: null };
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export type AgentsLoadState = "idle" | "loading" | "loaded" | "error";

export interface WorkspaceStoreSnapshot {
  visible: readonly WorkspaceRef[];
  selection: WorkspaceRef | null;
  agents: readonly AgentHealthRow[];
  agentsState: AgentsLoadState;
  agentsError: string | null;
  generation: number;
}

export interface EpochGuardLike {
  currentEpoch(): number;
  runGuarded<T>(epoch: number, work: () => Promise<T>): Promise<GuardedResult<T>>;
}

export interface WorkspaceStore {
  subscribe(listener: (snapshot: WorkspaceStoreSnapshot) => void): () => void;
  getSnapshot(): WorkspaceStoreSnapshot;
  /** Validate/persist selection against the currently visible workspaces. */
  syncWorkspaces(visible: readonly WorkspaceRef[]): void;
  /** Select by workspace ID. Unknown/invisible IDs are ignored. */
  select(workspaceId: string): void;
  /** Refetch agents for the current selection (rows stay until replaced). */
  refreshAgents(): Promise<void>;
  retryAgents(): Promise<void>;
  /**
   * Drop selection and rows. Clears the persisted selection by default so a
   * later identity on this browser never inherits it; pass false only while
   * a session restore is in flight (initializing), where the same
   * identity's stored selection must survive a reload.
   */
  invalidate(clearStoredSelection?: boolean): void;
}

export function createWorkspaceStore(deps: {
  client: AgentsClientLike | null;
  guard: EpochGuardLike;
  storage?: StorageLike | null;
}): WorkspaceStore {
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
  let visible: readonly WorkspaceRef[] = [];
  let visibleKey = "";
  let selection: WorkspaceRef | null = null;
  let agents: readonly AgentHealthRow[] = [];
  let agentsState: AgentsLoadState = "idle";
  let agentsError: string | null = null;
  let generation = 0;
  const listeners = new Set<(snapshot: WorkspaceStoreSnapshot) => void>();

  function snapshot(): WorkspaceStoreSnapshot {
    return { visible, selection, agents, agentsState, agentsError, generation };
  }

  function emit(): void {
    const snap = snapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function storedId(): string | null {
    try {
      return storage?.getItem(SELECTED_WORKSPACE_STORAGE_KEY) ?? null;
    } catch {
      return null;
    }
  }

  function persist(id: string | null): void {
    try {
      if (id === null) {
        storage?.removeItem(SELECTED_WORKSPACE_STORAGE_KEY);
      } else {
        storage?.setItem(SELECTED_WORKSPACE_STORAGE_KEY, id);
      }
    } catch {
      // Storage can be unavailable (private mode); selection still works
      // in-memory for the session, it just will not survive a reload.
    }
  }

  function resolveSelection(): WorkspaceRef | null {
    const currentSelection = selection;
    if (currentSelection !== null) {
      const current = visible.find((candidate) => candidate.id === currentSelection.id);
      if (current !== undefined) {
        return current;
      }
    }
    const stored = storedId();
    if (stored !== null) {
      const found = visible.find((candidate) => candidate.id === stored);
      if (found !== undefined) {
        return found;
      }
    }
    return visible[0] ?? null;
  }

  async function loadAgents(gen: number, workspaceId: string): Promise<void> {
    if (deps.client === null) {
      if (gen === generation) {
        agents = [];
        agentsState = "error";
        agentsError = "Workspace data is not configured.";
        emit();
      }
      return;
    }
    const epoch = deps.guard.currentEpoch();
    const result = await deps.guard.runGuarded(epoch, () =>
      fetchAgents(deps.client as AgentsClientLike, workspaceId),
    );
    // Dropped when the session identity moved on mid-flight; the generation
    // check drops results for a workspace that is no longer selected.
    if (result.status === "dropped" || gen !== generation) {
      return;
    }
    if (result.value.error !== null) {
      agents = [];
      agentsState = "error";
      agentsError = result.value.error;
    } else {
      agents = result.value.agents;
      agentsState = "loaded";
      agentsError = null;
    }
    emit();
  }

  function applySelection(next: WorkspaceRef | null): void {
    generation += 1;
    selection = next;
    // Clear synchronously: rows from the previous selection must never be
    // visible under the new one, even for one painted frame.
    agents = [];
    agentsError = null;
    agentsState = next === null ? "idle" : "loading";
    persist(next?.id ?? null);
    emit();
    if (next !== null) {
      void loadAgents(generation, next.id);
    }
  }

  const store: WorkspaceStore = {
    subscribe(listener) {
   
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return snapshot();
    },

    syncWorkspaces(nextVisible) {
      const nextKey = nextVisible.map((workspace) => workspace.id).join("\n");
      const prevKey = visibleKey;
      visible = nextVisible;
      visibleKey = nextKey;
      const resolved = resolveSelection();
      if (resolved?.id === selection?.id) {
        // Selection survived the visible-list update; refetch nothing, but
        // repaint when the picker options themselves changed.
        selection = resolved;
        if (nextKey !== prevKey) {
          emit();
        }
        return;
      }
      applySelection(resolved);
    },

    select(workspaceId) {
      if (workspaceId === selection?.id) {
        return;
      }
      const next = visible.find((candidate) => candidate.id === workspaceId);
      if (next === undefined) {
        return; // Invisible IDs are never applied or persisted.
      }
      applySelection(next);
    },

    refreshAgents() {
      if (selection === null) {
        return Promise.resolve();
      }
      agentsState = "loading";
      agentsError = null;
      emit();
      return loadAgents(generation, selection.id);
    },

    retryAgents() {
      return store.refreshAgents();
    },

    invalidate(clearStoredSelection = true) {
      const hadState =
        selection !== null || agents.length > 0 || agentsState !== "idle" || visible.length > 0;
      generation += 1;
      visible = [];
      visibleKey = "";
      selection = null;
      agents = [];
      agentsState = "idle";
      agentsError = null;
      if (clearStoredSelection) {
        persist(null);
      }
      if (hadState) {
        emit();
      }
    },
  };
  return store;
}
