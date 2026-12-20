// Coordination-context retention across OMP compaction.
//
// OMP compaction replaces model-visible context; it does not restart
// extensions, does not change the session id, and does not re-register
// the session. This module keeps the session's active coordination ids
// (workspace, plan, task) in the per-session record — updated whenever
// a tool successfully loads or acts on a task — and persists a snapshot
// of those ids ONLY through the documented `pi.appendEntry` custom-entry
// surface (`ExtensionAPI.appendEntry`, wired by the host to
// `sessionManager.appendCustomEntry`, which persists a
// `{type: "custom", customType, data}` entry in the session file).
// Custom entries are session state, not model messages: they survive
// compaction with the branch and can be read back from the branch after
// a process restart or session resume. Nothing else is persisted — no
// transcript text, no compaction summary, and nothing is sent to the
// daemon (there is no retention endpoint; `appendEntry` is local).
//
// Installed-contract sources (omp 19.8.3, verified against the installed
// binary and `omp://extensions.md`):
//   - `session_before_compact` event: `{type, preparation, branchEntries,
//     customInstructions, signal}`; handler result
//     `{cancel?: boolean, compaction?: CompactionResult}`. Returning
//     `cancel` vetoes the compaction and returning `compaction` supplies
//     a replacement result — this module does neither; it only retains
//     ids and lets the host compaction proceed untouched.
//   - `auto_compaction_start` event: `{type, reason, action}`;
//     `auto_compaction_end` event: `{type, action, result?, aborted,
//     willRetry, errorMessage?, skipped?}` (`result` is a
//     `CompactionResult` carrying summary text — never read, stored, or
//     logged here). `manual_compaction_start` (`{type, mode?}`) and
//     `manual_compaction_end` (`{type, result?, aborted, skipped?,
//     errorMessage?}`) are the manual-drive counterparts. Status
//     handlers record scalar status locally and log it; they never wake
//     the model (`sendUserMessage`), never re-register a session, and
//     never call the daemon.
//   - `session.compacting` (`{sessionId, messages}` →
//     `{context?, prompt?, preserveData?}`) exists but is not used: it
//     hands the handler the full messages-to-summarize and exists to
//     steer summarization, which is the host compactor's job, not this
//     bridge's. The custom entry below carries strictly less (ids only)
//     through a surface meant for extension state.
//
// The handler context's `sessionManager` is documented read-only; the
// restore read therefore uses only its branch/entry listing when the
// host provides one and degrades to the in-process record when it does
// not. Writes go through `pi.appendEntry`, never through the manager.
import type { Logger } from "../daemon/launcher.js";
import type {
  AutoCompactionEndEventLike,
  AutoCompactionStartEventLike,
  ManualCompactionEndEventLike,
  ManualCompactionStartEventLike,
  SessionBeforeCompactEventLike,
} from "../types.js";

/** Custom-entry type under which the retained-ids snapshot is persisted. */
export const RETAINED_CONTEXT_CUSTOM_TYPE = "together-code-coordination-context";

/** Upper bound on locally recorded compaction status events per session. */
const MAX_STATUS_EVENTS = 50;

/**
 * The ids snapshot persisted at compaction time. Ids only: no titles, no
 * transcript, no summary. `planId` is the task's plan (the work container
 * a task belongs to); it is null when the bound task has no plan.
 */
export interface RetainedCoordinationContext {
  sessionId: string;
  workspaceId: string | null;
  planId: number | null;
  taskId: number | null;
}

/**
 * Live per-session coordination context. `taskId`/`planId` stay null
 * until a tool successfully loads or acts on a task — nothing is ever
 * invented for an unbound session.
 */
export interface CoordinationContextState {
  sessionId: string;
  workspaceId: string | null;
  planId: number | null;
  taskId: number | null;
  /** Locally observed compaction status (scalars only; newest last). */
  statusEvents: CompactionStatusRecord[];
}

/** One task touch reported by the tool service after a successful call. */
export interface TaskActivity {
  taskId: number;
  /** Present when the touch carried a daemon task row. */
  workspaceId?: string;
  /** Present (`null` included) when the touch carried a daemon task row. */
  planId?: number | null;
}

/**
 * Scalar-only compaction status record. Deliberately excludes the
 * compaction result/summary and error text: status is observed locally,
 * never retained as content and never forwarded anywhere.
 */
export interface CompactionStatusRecord {
  kind: "auto_start" | "auto_end" | "manual_start" | "manual_end";
  reason?: string;
  action?: string;
  mode?: string;
  aborted?: boolean;
  willRetry?: boolean;
  skipped?: boolean;
  /** Whether the end event carried an error message (text not kept). */
  hasError: boolean;
}

export type CompactionStatusEventLike =
  | AutoCompactionStartEventLike
  | AutoCompactionEndEventLike
  | ManualCompactionStartEventLike
  | ManualCompactionEndEventLike;

export function createCoordinationContext(
  sessionId: string,
  workspaceId: string | null = null,
): CoordinationContextState {
  return {
    sessionId,
    workspaceId: workspaceId !== null && workspaceId !== "" ? workspaceId : null,
    planId: null,
    taskId: null,
    statusEvents: [],
  };
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Record that this session loaded/acted on a task. Invalid ids are
 * ignored. An activity naming a different workspace than the bound one
 * is ignored wholesale: retained context must never cross workspace (or
 * session) boundaries by accident.
 */
export function noteTaskActivity(state: CoordinationContextState, activity: TaskActivity): void {
  if (!isPositiveInt(activity?.taskId)) return;
  const workspaceId =
    typeof activity.workspaceId === "string" && activity.workspaceId !== ""
      ? activity.workspaceId
      : undefined;
  if (workspaceId !== undefined && state.workspaceId !== null && workspaceId !== state.workspaceId) {
    return;
  }
  state.taskId = activity.taskId;
  if (workspaceId !== undefined) state.workspaceId = workspaceId;
  if ("planId" in activity) {
    state.planId = isPositiveInt(activity.planId) ? activity.planId : null;
  }
}

/** The retained task id for omitted-id tool calls, or undefined when unbound. */
export function retainedTaskId(state: CoordinationContextState): number | undefined {
  return state.taskId ?? undefined;
}

/**
 * The snapshot to persist at compaction time, or null when no task is
 * bound (nothing is written for an unbound session — workspace/session
 * ids alone are re-derived from registration, never invented here).
 */
export function snapshotRetainedContext(
  state: CoordinationContextState,
): RetainedCoordinationContext | null {
  if (state.taskId === null) return null;
  return {
    sessionId: state.sessionId,
    workspaceId: state.workspaceId,
    planId: state.planId,
    taskId: state.taskId,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseSnapshot(data: unknown): RetainedCoordinationContext | null {
  const record = asRecord(data);
  if (record === null) return null;
  if (typeof record["sessionId"] !== "string" || record["sessionId"] === "") return null;
  return {
    sessionId: record["sessionId"],
    workspaceId:
      typeof record["workspaceId"] === "string" && record["workspaceId"] !== ""
        ? record["workspaceId"]
        : null,
    planId: isPositiveInt(record["planId"]) ? record["planId"] : null,
    taskId: isPositiveInt(record["taskId"]) ? record["taskId"] : null,
  };
}

/**
 * Adopt the latest retained snapshot found in `entries` (branch or full
 * entry listing), when it belongs to this session — and, when both sides
 * know a workspace, to this workspace. Only the latest matching entry is
 * considered: a snapshot that fails validation is not skipped in favour
 * of an older one, so a stale or foreign snapshot can never resurrect
 * the wrong task. Returns the adopted snapshot, or null.
 */
export function restoreRetainedContext(
  state: CoordinationContextState,
  entries: readonly unknown[],
): RetainedCoordinationContext | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = asRecord(entries[i]);
    if (entry === null) continue;
    if (entry["type"] !== "custom" || entry["customType"] !== RETAINED_CONTEXT_CUSTOM_TYPE) {
      continue;
    }
    const snapshot = parseSnapshot(entry["data"]);
    if (snapshot === null) return null;
    if (snapshot.sessionId !== state.sessionId) return null;
    if (
      snapshot.workspaceId !== null &&
      state.workspaceId !== null &&
      snapshot.workspaceId !== state.workspaceId
    ) {
      return null;
    }
    if (snapshot.taskId !== null) state.taskId = snapshot.taskId;
    if (snapshot.planId !== null) state.planId = snapshot.planId;
    if (state.workspaceId === null) state.workspaceId = snapshot.workspaceId;
    return snapshot;
  }
  return null;
}

/** Structural slice of the host session-manager listing used for restore. */
export interface SessionEntryListingLike {
  getBranch?: () => unknown;
  getEntries?: () => unknown;
}

/**
 * Restore from the host's entry listing when it exposes one (`getBranch`
 * preferred, then `getEntries`). A host without either listing, or a
 * listing that throws, simply leaves the in-process record as-is.
 */
export function restoreFromSessionManager(
  state: CoordinationContextState,
  sessionManager: SessionEntryListingLike,
): RetainedCoordinationContext | null {
  let listing: unknown;
  try {
    listing = sessionManager.getBranch?.() ?? sessionManager.getEntries?.();
  } catch {
    return null;
  }
  if (!Array.isArray(listing)) return null;
  return restoreRetainedContext(state, listing);
}

export interface BeforeCompactDeps {
  /** `pi.appendEntry` bound by the caller (method call, receiver intact). */
  appendEntry?: (customType: string, data: unknown) => void;
  logger?: Logger;
}

/**
 * `session_before_compact` handling: persist the retained ids snapshot
 * through the custom-entry surface (ids only) and log locally. Never
 * cancels the compaction and never supplies a replacement result — the
 * host compactor runs untouched. A failing `appendEntry` (host without
 * an append handler) is logged and swallowed: the in-process record
 * still carries the ids for the next turn in this process.
 */
export function handleSessionBeforeCompact(
  state: CoordinationContextState,
  _event: SessionBeforeCompactEventLike,
  deps: BeforeCompactDeps = {},
): void {
  const snapshot = snapshotRetainedContext(state);
  if (snapshot === null) {
    deps.logger?.("compaction: session_before_compact with no bound task; retaining nothing", {
      session_id: state.sessionId,
    });
    return;
  }
  if (deps.appendEntry !== undefined) {
    try {
      deps.appendEntry(RETAINED_CONTEXT_CUSTOM_TYPE, snapshot);
    } catch (err) {
      deps.logger?.("compaction: appendEntry failed; ids retained in-process only", {
        session_id: state.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
  }
  deps.logger?.("compaction: coordination ids retained across compaction", {
    session_id: snapshot.sessionId,
    workspace_id: snapshot.workspaceId,
    plan_id: snapshot.planId,
    task_id: snapshot.taskId,
  });
}

function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function boolField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

/**
 * Observe one compaction status event (`auto_compaction_*` /
 * `manual_compaction_*`): record scalar status locally and log it. The
 * event's compaction result (summary text) and error message text are
 * deliberately not copied — only whether an error was present. This
 * handler performs no wake, no registration, and no daemon call.
 */
export function handleCompactionStatus(
  state: CoordinationContextState,
  event: CompactionStatusEventLike,
  logger?: Logger,
): CompactionStatusRecord {
  const record = asRecord(event) ?? {};
  const kind: CompactionStatusRecord["kind"] =
    event.type === "auto_compaction_start"
      ? "auto_start"
      : event.type === "auto_compaction_end"
        ? "auto_end"
        : event.type === "manual_compaction_start"
          ? "manual_start"
          : "manual_end";
  const status: CompactionStatusRecord = {
    kind,
    hasError: strField(record, "errorMessage") !== undefined,
  };
  const reason = strField(record, "reason");
  if (reason !== undefined) status.reason = reason;
  const action = strField(record, "action");
  if (action !== undefined) status.action = action;
  const mode = strField(record, "mode");
  if (mode !== undefined) status.mode = mode;
  const aborted = boolField(record, "aborted");
  if (aborted !== undefined) status.aborted = aborted;
  const willRetry = boolField(record, "willRetry");
  if (willRetry !== undefined) status.willRetry = willRetry;
  const skipped = boolField(record, "skipped");
  if (skipped !== undefined) status.skipped = skipped;

  state.statusEvents.push(status);
  if (state.statusEvents.length > MAX_STATUS_EVENTS) state.statusEvents.shift();
  logger?.("compaction: status observed", { session_id: state.sessionId, ...status });
  return status;
}
