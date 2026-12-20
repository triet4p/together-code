import type { GuardedResult } from "./session";
import type { EpochGuardLike } from "./workspaces";

// Inbox compose + sent-history for one selected workspace, answered
// through the guarded owner operation only.
//
// Schema mapping (supabase/migrations/0001_core_schema.sql):
// - inbox: id, workspace_id, target_agent_id (nullable),
//   target_session_id (nullable), message, dedup_key,
//   status ('pending' | 'delivered' | 'acked'), delivered_at,
//   acked_at, created_at, updated_at; unique (workspace_id, dedup_key).
// This module enqueues only via the `owner_enqueue_inbox` RPC with
// `p_target_agent_id` explicitly null (the deployed signature has no
// session parameter), so delivery is workspace-level: the daemon hands
// the row to its currently registered main session. It never writes
// the table directly and never targets an agent or session snapshot.
//
// A send action owns one dedup key, minted with `crypto.randomUUID()`
// when the action begins and retained across every retry and readback
// of that action. After the action is confirmed queued (or the user
// explicitly starts a new message), the next send is a new action with
// a new key, so the same text sent intentionally again lands as a
// second row.
//
// Outcomes are decided by the confirmed row, never by request timing:
// after any RPC result the row is read back by (workspace_id,
// dedup_key). A matching stored message confirms the send; a different
// stored message is a conflict that is shown read-only and never
// overwritten; no row means the send is unconfirmed, and retry reuses
// the same key and locked message.

export const MAX_MESSAGE_CHARS = 4000;

export const INBOX_RPC = "owner_enqueue_inbox";

export const INBOX_LIMIT = 20;

/** Honest delivery copy shown wherever a row is labelled queued. */
export const QUEUED_COPY =
  "Queued — the agent picks this up when running; queued does not mean delivered/acked.";

const INBOX_COLUMNS =
  "id,target_agent_id,target_session_id,message,dedup_key,status,delivered_at,acked_at,created_at,updated_at";

export interface InboxRow {
  id: number;
  message: string;
  status: string;
  dedupKey: string;
  targetAgentId: string | null;
  targetSessionId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface InboxQueryLike
  extends PromiseLike<{ data: unknown; error: { message: string } | null }> {
  select(columns: string): InboxQueryLike;
  eq(column: string, value: string | number): InboxQueryLike;
  order(column: string, options?: { ascending?: boolean }): InboxQueryLike;
  limit(count: number): InboxQueryLike;
}

export interface RpcResultLike {
  data: unknown;
  error: { message: string } | null;
}

export interface InboxClientLike {
  from(table: string): InboxQueryLike;
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResultLike>;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseInboxRows(data: unknown): InboxRow[] | null {
  if (!Array.isArray(data)) {
    return null;
  }
  const rows: InboxRow[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const id = numberOrNull(record["id"]);
    if (id === null || typeof record["message"] !== "string") continue;
    rows.push({
      id,
      message: record["message"],
      status: typeof record["status"] === "string" ? record["status"] : "",
      dedupKey: typeof record["dedup_key"] === "string" ? record["dedup_key"] : "",
      targetAgentId: stringOrNull(record["target_agent_id"]),
      targetSessionId: stringOrNull(record["target_session_id"]),
      createdAt: stringOrNull(record["created_at"]),
      updatedAt: stringOrNull(record["updated_at"]),
    });
  }
  return rows;
}

function compareRowsDesc(a: InboxRow, b: InboxRow): number {
  const aMs = a.createdAt === null ? Number.NaN : Date.parse(a.createdAt);
  const bMs = b.createdAt === null ? Number.NaN : Date.parse(b.createdAt);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  if (Number.isNaN(aMs) !== Number.isNaN(bMs)) {
    return Number.isNaN(aMs) ? 1 : -1;
  }
  return b.id - a.id;
}

/** Display order: created_at descending, then id descending. */
export function sortInboxDesc(rows: readonly InboxRow[]): InboxRow[] {
  return [...rows].sort(compareRowsDesc);
}

/**
 * Display label for a stored status. `pending` is shown as "Queued";
 * `delivered` and `acked` are shown near-verbatim (lowercase) so the
 * label never implies more than the row itself proves. Any other
 * stored value passes through unchanged.
 */
export function inboxStatusLabel(status: string): string {
  if (status === "pending") {
    return "Queued";
  }
  return status;
}

/**
 * Client validation mirroring the server rule: the message, after
 * trimming, must be 1..4000 characters. Returns the trimmed text to
 * send (the server stores the trimmed form) or the error to show.
 * A validation error must never reach the RPC and never mint a key.
 */
export function validateMessage(raw: string): { trimmed: string; error: string | null } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { trimmed, error: "Enter a message before sending." };
  }
  if (trimmed.length > MAX_MESSAGE_CHARS) {
    return {
      trimmed,
      error: `Message is too long — at most ${MAX_MESSAGE_CHARS} characters after trimming.`,
    };
  }
  return { trimmed, error: null };
}

/** Recent inbox rows for one workspace via RLS select. Never writes. */
export async function fetchRecentInbox(
  client: InboxClientLike,
  workspaceId: string,
): Promise<{ rows: InboxRow[]; error: string | null }> {
  const { data, error } = await client
    .from("inbox")
    .select(INBOX_COLUMNS)
    .eq("workspace_id", workspaceId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(INBOX_LIMIT);
  if (error !== null) {
    return { rows: [], error: error.message };
  }
  const parsed = parseInboxRows(data);
  if (parsed === null) {
    return { rows: [], error: "Unexpected inbox response." };
  }
  return { rows: sortInboxDesc(parsed).slice(0, INBOX_LIMIT), error: null };
}

/** Authorized readback of the row one send action owns, by dedup key. */
export async function fetchInboxByKey(
  client: InboxClientLike,
  workspaceId: string,
  dedupKey: string,
): Promise<{ row: InboxRow | null; error: string | null }> {
  const { data, error } = await client
    .from("inbox")
    .select(INBOX_COLUMNS)
    .eq("workspace_id", workspaceId)
    .eq("dedup_key", dedupKey)
    .order("id", { ascending: true });
  if (error !== null) {
    return { row: null, error: error.message };
  }
  const parsed = parseInboxRows(data);
  if (parsed === null) {
    return { row: null, error: "Unexpected inbox response." };
  }
  const row = parsed.find(
    (candidate) => candidate.dedupKey === dedupKey,
  );
  return { row: row ?? null, error: null };
}

export type InboxComposeStatus =
  | "idle"
  | "sending"
  | "queued"
  | "conflict"
  | "uncertain";

export interface InboxComposeState {
  draft: string;
  /** Trimmed message locked when the current action began. */
  lockedMessage: string | null;
  /** Stable per-action key; retained across retries and readbacks. */
  dedupKey: string | null;
  status: InboxComposeStatus;
  /** Validation error, or the generic unconfirmed-send message. */
  error: string | null;
  /** Confirmed row for a queued action. */
  confirmed: InboxRow | null;
  /** Stored row that owns the key with a different message. */
  conflict: InboxRow | null;
}

export type InboxLoadState = "idle" | "loading" | "loaded" | "error";

export interface InboxSnapshot {
  workspaceId: string | null;
  sent: readonly InboxRow[];
  compose: InboxComposeState;
  state: InboxLoadState;
  error: string | null;
  generation: number;
}

export type SendAttemptResult =
  | "queued"
  | "conflict"
  | "uncertain"
  | "validation-error"
  | "already-sending"
  | "not-actionable"
  | "dropped";

type SendWorkResult =
  | { kind: "queued"; row: InboxRow }
  | { kind: "conflict"; row: InboxRow }
  | { kind: "uncertain" };

/** Shown when a send/retry is refused because the live connection is not up. */
export const SEND_BLOCKED_MESSAGE =
  "You are not connected live right now, so this message was not sent. Your draft is kept — reconnect and send again.";

const UNCERTAIN_MESSAGE =
  "Your message could not be confirmed. Please try again.";

export interface InboxStore {
  subscribe(listener: (snapshot: InboxSnapshot) => void): () => void;
  getSnapshot(): InboxSnapshot;
  syncSelection(workspaceId: string | null): void;
  refresh(): Promise<void>;
  retry(): Promise<void>;
  invalidate(): void;
  /** Record a draft without notifying: typing must not repaint the form. */
  updateDraft(draft: string): void;
  send(rawMessage: string): Promise<SendAttemptResult>;
  /** Retry an unconfirmed action with its locked key and message. */
  retrySend(): Promise<SendAttemptResult>;
  /** Forget the current action (key included) and offer a blank compose. */
  newMessage(): void;
}

function emptyCompose(draft = ""): InboxComposeState {
  return {
    draft,
    lockedMessage: null,
    dedupKey: null,
    status: "idle",
    error: null,
    confirmed: null,
    conflict: null,
  };
}

export function createInboxStore(deps: {
  client: InboxClientLike | null;
  guard: EpochGuardLike;
  /** Key source for a new send action; defaults to `crypto.randomUUID()`. */
  mintKey?: () => string;
  /**
   * Live-connection gate for submits (defaults to always allowed). When it
   * returns false, sends/retries are refused before any RPC or key mint and
   * the draft/locked action is kept. Nothing is queued for later auto-send.
   */
  canSubmit?: () => boolean;
}): InboxStore {
  const canSubmit = deps.canSubmit ?? ((): boolean => true);
  const mintKey = deps.mintKey ?? ((): string => globalThis.crypto.randomUUID());
  let workspaceId: string | null = null;
  let sent: InboxRow[] = [];
  let state: InboxLoadState = "idle";
  let error: string | null = null;
  let generation = 0;
  // Drafts and in-flight action keys belong to their workspace and are
  // kept in memory only (never persisted) so switching away and back
  // resumes the same action. Sign-out (`invalidate`) forgets them all.
  const composeByWorkspace: Record<string, InboxComposeState> = {};
  const listeners = new Set<(snapshot: InboxSnapshot) => void>();

  function composeFor(id: string | null): InboxComposeState {
    if (id === null) {
      return emptyCompose();
    }
    return composeByWorkspace[id] ?? emptyCompose();
  }

  function snapshot(): InboxSnapshot {
    return {
      workspaceId,
      sent,
      compose: composeFor(workspaceId),
      state,
      error,
      generation,
    };
  }

  function emit(): void {
    const snap = snapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function setCompose(id: string, next: InboxComposeState): void {
    composeByWorkspace[id] = next;
  }

  async function load(gen: number, targetWorkspaceId: string): Promise<void> {
    if (deps.client === null) {
      if (gen === generation) {
        sent = [];
        state = "error";
        error = "Workspace data is not configured.";
        emit();
      }
      return;
    }
    const epoch = deps.guard.currentEpoch();
    const result: GuardedResult<{ rows: InboxRow[]; error: string | null }> =
      await deps.guard.runGuarded(epoch, () =>
        fetchRecentInbox(deps.client as InboxClientLike, targetWorkspaceId),
      );
    if (result.status === "dropped" || gen !== generation) {
      return;
    }
    if (result.value.error !== null) {
      sent = [];
      state = "error";
      error = result.value.error;
    } else {
      sent = result.value.rows;
      state = "loaded";
      error = null;
    }
    emit();
  }

  // The late result of an abandoned action is never applied to the
  // current view. Its own workspace entry, when it still exists (the
  // user simply switched away), falls back to `uncertain` with the
  // locked key and draft intact so returning can retry or reconcile
  // from the sent list; after sign-out the entry is already forgotten.
  function abandonInFlight(targetWorkspaceId: string): void {
    const current = composeByWorkspace[targetWorkspaceId];
    if (current !== undefined && current.status === "sending") {
      composeByWorkspace[targetWorkspaceId] = {
        ...current,
        status: "uncertain",
        error: UNCERTAIN_MESSAGE,
      };
      // Repaint now: if the user already switched back to this
      // workspace, the stale "Sending…" must clear immediately, not
      // wait for the 5s tick. That workspace's sent list may also
      // predate the landed row, so refresh it as well.
      emit();
      if (workspaceId === targetWorkspaceId) {
        void load(generation, targetWorkspaceId);
      }
    }
  }

  async function reconcile(
    client: InboxClientLike,
    targetWorkspaceId: string,
    dedupKey: string,
    lockedMessage: string,
  ): Promise<SendWorkResult> {
    let readback: { row: InboxRow | null; error: string | null };
    try {
      readback = await fetchInboxByKey(client, targetWorkspaceId, dedupKey);
    } catch {
      return { kind: "uncertain" };
    }
    const stored = readback.row;
    if (stored !== null) {
      if (stored.message === lockedMessage) {
        return { kind: "queued", row: stored };
      }
      return { kind: "conflict", row: stored };
    }
    return { kind: "uncertain" };
  }

  async function runAction(
    targetWorkspaceId: string,
    dedupKey: string,
    lockedMessage: string,
    draft: string,
  ): Promise<SendAttemptResult> {
    const client = deps.client as InboxClientLike;
    const gen = generation;
    setCompose(targetWorkspaceId, {
      draft,
      lockedMessage,
      dedupKey,
      status: "sending",
      error: null,
      confirmed: null,
      conflict: null,
    });
    emit();

    const epoch = deps.guard.currentEpoch();
    const work = async (): Promise<SendWorkResult> => {
      try {
        await client.rpc(INBOX_RPC, {
          p_workspace_id: targetWorkspaceId,
          p_message: lockedMessage,
          p_dedup_key: dedupKey,
          p_target_agent_id: null,
        });
      } catch {
        // Ignored by design: success, refusal, and ambiguous failure
        // all reconcile the same way below.
      }
      // The confirmed row decides, never the RPC timing.
      return reconcile(client, targetWorkspaceId, dedupKey, lockedMessage);
    };

    const guarded: GuardedResult<SendWorkResult> =
      await deps.guard.runGuarded(epoch, work);
    if (guarded.status === "dropped" || gen !== generation || workspaceId !== targetWorkspaceId) {
      abandonInFlight(targetWorkspaceId);
      return "dropped";
    }

    const current = composeFor(targetWorkspaceId);
    if (guarded.value.kind === "queued") {
      setCompose(targetWorkspaceId, {
        ...current,
        status: "queued",
        error: null,
        confirmed: guarded.value.row,
        conflict: null,
      });
      emit();
      void load(gen, targetWorkspaceId);
      return "queued";
    }
    if (guarded.value.kind === "conflict") {
      setCompose(targetWorkspaceId, {
        ...current,
        status: "conflict",
        error: null,
        confirmed: null,
        conflict: guarded.value.row,
      });
      emit();
      return "conflict";
    }
    setCompose(targetWorkspaceId, {
      ...current,
      status: "uncertain",
      error: UNCERTAIN_MESSAGE,
      confirmed: null,
      conflict: null,
    });
    emit();
    return "uncertain";
  }

  const store: InboxStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return snapshot();
    },

    syncSelection(nextWorkspaceId) {
      if (nextWorkspaceId === workspaceId) {
        return;
      }
      generation += 1;
      workspaceId = nextWorkspaceId;
      sent = [];
      error = null;
      state = nextWorkspaceId === null ? "idle" : "loading";
      emit();
      if (nextWorkspaceId !== null) {
        void load(generation, nextWorkspaceId);
      }
    },

    refresh() {
      if (workspaceId === null) {
        return Promise.resolve();
      }
      state = "loading";
      error = null;
      emit();
      return load(generation, workspaceId);
    },

    retry() {
      return store.refresh();
    },

    invalidate() {
      const hadState =
        workspaceId !== null ||
        sent.length > 0 ||
        state !== "idle" ||
        Object.keys(composeByWorkspace).length > 0;
      generation += 1;
      workspaceId = null;
      sent = [];
      state = "idle";
      error = null;
      for (const key of Object.keys(composeByWorkspace)) {
        delete composeByWorkspace[key];
      }
      if (hadState) {
        emit();
      }
    },

    updateDraft(draft) {
      if (workspaceId === null) {
        return;
      }
      const current = composeFor(workspaceId);
      if (current.status === "sending" || current.status === "conflict") {
        return;
      }
      // Silent by design: the view updates its own character count; a
      // notify here would repaint (and refocus) the textarea per keystroke.
      // A queued action keeps its confirmed panel until `newMessage`.
      setCompose(workspaceId, { ...current, draft });
    },

    async send(rawMessage) {
      const targetWorkspaceId = workspaceId;
      if (targetWorkspaceId === null || deps.client === null) {
        return "not-actionable";
      }
      const current = composeFor(targetWorkspaceId);
      if (current.status === "sending") {
        return "already-sending";
      }
      if (current.status === "conflict") {
        return "not-actionable";
      }
      if (current.status === "uncertain") {
        // The action is still open: retrying means the locked key and
        // message, never a freshly minted key or edited text.
        return store.retrySend();
      }
      if (!canSubmit()) {
        setCompose(targetWorkspaceId, {
          ...current,
          draft: rawMessage,
          status: "idle",
          error: SEND_BLOCKED_MESSAGE,
        });
        emit();
        return "not-actionable";
      }
      const { trimmed, error: validationError } = validateMessage(rawMessage);
      if (validationError !== null) {
        setCompose(targetWorkspaceId, {
          ...emptyCompose(rawMessage),
          status: "idle",
          error: validationError,
        });
        emit();
        return "validation-error";
      }
      // A send from `idle` begins a new action; a send after a queued
      // confirmation is likewise a new intentional action. Either way
      // this action mints its own key exactly once, here.
      const dedupKey = mintKey();
      return runAction(targetWorkspaceId, dedupKey, trimmed, rawMessage);
    },

    async retrySend() {
      const targetWorkspaceId = workspaceId;
      if (targetWorkspaceId === null || deps.client === null) {
        return "not-actionable";
      }
      const current = composeFor(targetWorkspaceId);
      if (current.status === "sending") {
        return "already-sending";
      }
      if (
        current.status !== "uncertain" ||
        current.dedupKey === null ||
        current.lockedMessage === null
      ) {
        return "not-actionable";
      }
      if (!canSubmit()) {
        setCompose(targetWorkspaceId, {
          ...current,
          error: SEND_BLOCKED_MESSAGE,
        });
        emit();
        return "not-actionable";
      }
      return runAction(
        targetWorkspaceId,
        current.dedupKey,
        current.lockedMessage,
        current.draft,
      );
    },

    newMessage() {
      if (workspaceId === null) {
        return;
      }
      const current = composeFor(workspaceId);
      if (current.status === "sending") {
        return;
      }
      setCompose(workspaceId, emptyCompose());
      emit();
    },
  };
  return store;
}
