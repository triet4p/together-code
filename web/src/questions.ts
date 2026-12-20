import type { GuardedResult } from "./session";
import type { EpochGuardLike } from "./workspaces";

// Pending questions for one selected workspace, answered through the
// guarded owner operation only.
//
// Schema mapping (supabase/migrations/0001_core_schema.sql):
// - questions: id, workspace_id, asking_agent_id (nullable),
//   session_id (nullable), prompt, status ('pending' | 'answered' |
//   'timed_out'), answer (nullable), timeout_at (nullable),
//   answered_at (nullable), created_at, updated_at.
// This module lists rows still `pending` via an RLS select, and submits
// answers only via the `owner_answer_question` RPC. It never updates the
// table directly: the server-side pending-row guard is what makes a
// second submission harmless, and a readback after any RPC error decides
// whether the stored row matches what this client sent.
//
// Expiry is a client-side display/actionability rule, never a status
// relabel: a pending row whose `timeout_at` is at or before now is shown
// as expired and offers no form. The stored status stays `pending` —
// this module never writes `timed_out` and never implies a waiter is
// still held. (The server RPC additionally refuses past-deadline rows;
// see the migrations.)

export const MAX_ANSWER_CHARS = 4000;

const QUESTION_COLUMNS =
  "id,asking_agent_id,session_id,prompt,status,answer,timeout_at,answered_at,created_at";

export const ANSWER_RPC = "owner_answer_question";

export interface QuestionRow {
  id: number;
  prompt: string;
  askingAgentId: string | null;
  sessionId: string | null;
  status: string;
  answer: string | null;
  timeoutAt: string | null;
  answeredAt: string | null;
  createdAt: string | null;
}

export interface QuestionsQueryLike
  extends PromiseLike<{ data: unknown; error: { message: string } | null }> {
  select(columns: string): QuestionsQueryLike;
  eq(column: string, value: string | number): QuestionsQueryLike;
  order(column: string, options?: { ascending?: boolean }): QuestionsQueryLike;
}

export interface RpcResultLike {
  data: unknown;
  error: { message: string } | null;
}

export interface QuestionsClientLike {
  from(table: string): QuestionsQueryLike;
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResultLike>;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseQuestionRows(data: unknown): QuestionRow[] | null {
  if (!Array.isArray(data)) {
    return null;
  }
  const rows: QuestionRow[] = [];
  for (const row of data as readonly unknown[]) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const id = numberOrNull(record["id"]);
    if (id === null || typeof record["prompt"] !== "string") continue;
    rows.push({
      id,
      prompt: record["prompt"],
      askingAgentId: stringOrNull(record["asking_agent_id"]),
      sessionId: stringOrNull(record["session_id"]),
      status: typeof record["status"] === "string" ? record["status"] : "",
      answer: stringOrNull(record["answer"]),
      timeoutAt: stringOrNull(record["timeout_at"]),
      answeredAt: stringOrNull(record["answered_at"]),
      createdAt: stringOrNull(record["created_at"]),
    });
  }
  return rows;
}

function compareRows(a: QuestionRow, b: QuestionRow): number {
  const aMs = a.createdAt === null ? Number.NaN : Date.parse(a.createdAt);
  const bMs = b.createdAt === null ? Number.NaN : Date.parse(b.createdAt);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  if (Number.isNaN(aMs) !== Number.isNaN(bMs)) {
    return Number.isNaN(aMs) ? 1 : -1;
  }
  return a.id - b.id;
}

/** Deterministic display order: created_at ascending, then id. */
export function sortQuestions(rows: readonly QuestionRow[]): QuestionRow[] {
  return [...rows].sort(compareRows);
}

/**
 * Client validation mirroring the server rule: the answer, after
 * trimming, must be 1..4000 characters. Returns the trimmed text to
 * send (the server stores the trimmed form) or the error to show.
 * A validation error must never reach the RPC.
 */
export function validateAnswer(raw: string): { trimmed: string; error: string | null } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { trimmed, error: "Enter an answer before sending." };
  }
  if (trimmed.length > MAX_ANSWER_CHARS) {
    return {
      trimmed,
      error: `Answer is too long — at most ${MAX_ANSWER_CHARS} characters after trimming.`,
    };
  }
  return { trimmed, error: null };
}

export function parseInstantMs(iso: string | null): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * A pending row is expired for this client when its stored deadline is
 * at or before now. Expiry never changes the stored status and never
 * implies anybody is still waiting.
 */
export function isQuestionExpired(row: QuestionRow, nowMs: number): boolean {
  if (row.status !== "pending") return false;
  const deadlineMs = parseInstantMs(row.timeoutAt);
  return deadlineMs !== null && deadlineMs <= nowMs;
}

export interface DeadlineInfo {
  expired: boolean;
  /** e.g. "Deadline 2026-… (2h 5m remaining)" / "Expired 2026-…" / "No deadline". */
  label: string;
}

export function deadlineInfo(row: QuestionRow, nowMs: number): DeadlineInfo {
  const deadlineMs = parseInstantMs(row.timeoutAt);
  if (deadlineMs === null) {
    return { expired: false, label: "No deadline" };
  }
  const iso = new Date(deadlineMs).toISOString();
  if (deadlineMs <= nowMs) {
    return { expired: true, label: `Expired ${iso}` };
  }
  const remainingMs = deadlineMs - nowMs;
  const totalSeconds = Math.floor(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const span =
    hours > 0
      ? `${hours}h ${minutes}m remaining`
      : minutes > 0
        ? `${minutes}m ${seconds}s remaining`
        : `${seconds}s remaining`;
  return { expired: false, label: `Deadline ${iso} (${span})` };
}

/** Pending rows for one workspace via RLS select. Never writes. */
export async function fetchPendingQuestions(
  client: QuestionsClientLike,
  workspaceId: string,
): Promise<{ questions: QuestionRow[]; error: string | null }> {
  const { data, error } = await client
    .from("questions")
    .select(QUESTION_COLUMNS)
    .eq("workspace_id", workspaceId)
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error !== null) {
    return { questions: [], error: error.message };
  }
  const parsed = parseQuestionRows(data);
  if (parsed === null) {
    return { questions: [], error: "Unexpected questions response." };
  }
  return { questions: sortQuestions(parsed), error: null };
}

/** Authorized readback of one question (any status) in one workspace. */
export async function fetchQuestionById(
  client: QuestionsClientLike,
  workspaceId: string,
  questionId: number,
): Promise<{ question: QuestionRow | null; error: string | null }> {
  const { data, error } = await client
    .from("questions")
    .select(QUESTION_COLUMNS)
    .eq("workspace_id", workspaceId)
    .eq("id", questionId)
    .order("id", { ascending: true });
  if (error !== null) {
    return { question: null, error: error.message };
  }
  const parsed = parseQuestionRows(data);
  if (parsed === null) {
    return { question: null, error: "Unexpected questions response." };
  }
  return { question: parsed[0] ?? null, error: null };
}

export type QuestionOutcomeKind = "none" | "answered-mine" | "answered-conflict";

export interface QuestionSubmitState {
  draft: string;
  submitting: boolean;
  error: string | null;
  outcomeKind: QuestionOutcomeKind;
  /** Stored answer text for answered-mine / answered-conflict outcomes. */
  outcomeAnswer: string | null;
}

export type QuestionsLoadState = "idle" | "loading" | "loaded" | "error";

export interface QuestionsSnapshot {
  workspaceId: string | null;
  questions: readonly QuestionRow[];
  submitById: Readonly<Record<number, QuestionSubmitState>>;
  state: QuestionsLoadState;
  error: string | null;
  generation: number;
}

export type SubmitAttemptResult =
  | "answered-mine"
  | "answered-conflict"
  | "retryable-error"
  | "validation-error"
  | "already-submitting"
  | "not-actionable"
  | "dropped";

type SubmitWorkResult =
  | { kind: "answered-mine"; answer: string }
  | { kind: "answered-conflict"; answer: string }
  | { kind: "retryable"; message: string };

const RETRYABLE_MESSAGE =
  "Your answer could not be confirmed. Please try again.";

/** Shown when a submit is refused because the live connection is not up. */
export const SUBMIT_BLOCKED_MESSAGE =
  "You are not connected live right now, so this answer was not sent. Your draft is kept — reconnect and try again.";

export interface QuestionsStore {
  subscribe(listener: (snapshot: QuestionsSnapshot) => void): () => void;
  getSnapshot(): QuestionsSnapshot;
  syncSelection(workspaceId: string | null): void;
  refresh(): Promise<void>;
  retry(): Promise<void>;
  invalidate(): void;
  /** Record a draft without notifying: typing must not repaint the form. */
  updateDraft(questionId: number, draft: string): void;
  submitAnswer(questionId: number, rawAnswer: string): Promise<SubmitAttemptResult>;
}

function emptySubmitState(draft = ""): QuestionSubmitState {
  return { draft, submitting: false, error: null, outcomeKind: "none", outcomeAnswer: null };
}

export function createQuestionsStore(deps: {
  client: QuestionsClientLike | null;
  guard: EpochGuardLike;
  /**
   * Live-connection gate for submits (defaults to always allowed). When it
   * returns false, submits are refused before any RPC and the draft is kept.
   */
  canSubmit?: () => boolean;
}): QuestionsStore {
  const canSubmit = deps.canSubmit ?? ((): boolean => true);
  let workspaceId: string | null = null;
  let questions: QuestionRow[] = [];
  let submitById: Record<number, QuestionSubmitState> = {};
  let state: QuestionsLoadState = "idle";
  let error: string | null = null;
  let generation = 0;
  const listeners = new Set<(snapshot: QuestionsSnapshot) => void>();

  function snapshot(): QuestionsSnapshot {
    return { workspaceId, questions, submitById, state, error, generation };
  }

  function emit(): void {
    const snap = snapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function setSubmit(questionId: number, next: QuestionSubmitState): void {
    submitById = { ...submitById, [questionId]: next };
  }

  async function load(gen: number, targetWorkspaceId: string): Promise<void> {
    if (deps.client === null) {
      if (gen === generation) {
        questions = [];
        state = "error";
        error = "Workspace data is not configured.";
        emit();
      }
      return;
    }
    const epoch = deps.guard.currentEpoch();
    const result: GuardedResult<{ questions: QuestionRow[]; error: string | null }> =
      await deps.guard.runGuarded(epoch, () =>
        fetchPendingQuestions(deps.client as QuestionsClientLike, targetWorkspaceId),
      );
    if (result.status === "dropped" || gen !== generation) {
      return;
    }
    if (result.value.error !== null) {
      questions = [];
      submitById = {};
      state = "error";
      error = result.value.error;
    } else {
      // Preserve drafts/errors/outcomes for questions still pending;
      // questions answered elsewhere simply leave the pending list.
      const nextSubmit: Record<number, QuestionSubmitState> = {};
      for (const row of result.value.questions) {
        const prior = submitById[row.id];
        nextSubmit[row.id] = prior ?? emptySubmitState();
      }
      questions = result.value.questions;
      submitById = nextSubmit;
      state = "loaded";
      error = null;
    }
    emit();
  }

  async function reconcile(
    client: QuestionsClientLike,
    targetWorkspaceId: string,
    questionId: number,
    trimmedSent: string,
    rpcMessage: string | null,
  ): Promise<SubmitWorkResult> {
    let readback: { question: QuestionRow | null; error: string | null };
    try {
      readback = await fetchQuestionById(client, targetWorkspaceId, questionId);
    } catch {
      return { kind: "retryable", message: RETRYABLE_MESSAGE };
    }
    const stored = readback.question;
    if (stored !== null && stored.status === "answered" && stored.answer !== null) {
      if (stored.answer === trimmedSent) {
        return { kind: "answered-mine", answer: stored.answer };
      }
      return { kind: "answered-conflict", answer: stored.answer };
    }
    void rpcMessage;
    return { kind: "retryable", message: RETRYABLE_MESSAGE };
  }

  const store: QuestionsStore = {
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
      questions = [];
      submitById = {};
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
        workspaceId !== null || questions.length > 0 || state !== "idle";
      generation += 1;
      workspaceId = null;
      questions = [];
      submitById = {};
      state = "idle";
      error = null;
      if (hadState) {
        emit();
      }
    },

    updateDraft(questionId, draft) {
      const prior = submitById[questionId] ?? emptySubmitState();
      // Silent by design: the view updates its own character count; a
      // notify here would repaint (and refocus) the textarea per keystroke.
      submitById = { ...submitById, [questionId]: { ...prior, draft } };
    },

    async submitAnswer(questionId, rawAnswer) {
      const targetWorkspaceId = workspaceId;
      const row = questions.find((candidate) => candidate.id === questionId);
      const prior = submitById[questionId] ?? emptySubmitState();
      if (targetWorkspaceId === null || row === undefined || deps.client === null) {
        return "not-actionable";
      }
      if (prior.submitting) {
        return "already-submitting";
      }
      if (prior.outcomeKind !== "none") {
        return "not-actionable";
      }
      if (!canSubmit()) {
        setSubmit(questionId, {
          ...prior,
          draft: rawAnswer,
          submitting: false,
          error: SUBMIT_BLOCKED_MESSAGE,
        });
        emit();
        return "not-actionable";
      }
      const { trimmed, error: validationError } = validateAnswer(rawAnswer);
      if (validationError !== null) {
        setSubmit(questionId, { ...prior, draft: rawAnswer, submitting: false, error: validationError });
        emit();
        return "validation-error";
      }
      if (isQuestionExpired(row, Date.now())) {
        setSubmit(questionId, {
          ...prior,
          draft: rawAnswer,
          submitting: false,
          error: "This question has expired and can no longer be answered.",
        });
        emit();
        return "not-actionable";
      }
      const client = deps.client;
      const gen = generation;
      setSubmit(questionId, {
        ...prior,
        draft: rawAnswer,
        submitting: true,
        error: null,
      });
      emit();

      const epoch = deps.guard.currentEpoch();
      const work = async (): Promise<SubmitWorkResult> => {
        let rpcErrorMessage: string | null = null;
        try {
          const { data, error: rpcError } = await client.rpc(ANSWER_RPC, {
            p_workspace_id: targetWorkspaceId,
            p_question_id: questionId,
            p_answer: trimmed,
          });
          if (rpcError === null && data === questionId) {
            return { kind: "answered-mine", answer: trimmed };
          }
          rpcErrorMessage = rpcError?.message ?? null;
        } catch (thrown) {
          rpcErrorMessage = thrown instanceof Error ? thrown.message : "rpc failed";
        }
        // Uncertain or refused: never trust the error alone. Read back
        // the stored row and decide from what is actually there.
        return reconcile(client, targetWorkspaceId, questionId, trimmed, rpcErrorMessage);
      };

      const guarded: GuardedResult<SubmitWorkResult> =
        await deps.guard.runGuarded(epoch, work);
      // Late result for a previous identity or workspace: drop it without
      // touching the current snapshot at all.
      if (guarded.status === "dropped" || gen !== generation || workspaceId !== targetWorkspaceId) {
        return "dropped";
      }

      const current = submitById[questionId] ?? emptySubmitState();
      if (guarded.value.kind === "answered-mine") {
        setSubmit(questionId, {
          ...current,
          submitting: false,
          error: null,
          outcomeKind: "answered-mine",
          outcomeAnswer: guarded.value.answer,
        });
        emit();
        return "answered-mine";
      }
      if (guarded.value.kind === "answered-conflict") {
        setSubmit(questionId, {
          ...current,
          submitting: false,
          error: null,
          outcomeKind: "answered-conflict",
          outcomeAnswer: guarded.value.answer,
        });
        emit();
        return "answered-conflict";
      }
      setSubmit(questionId, {
        ...current,
        submitting: false,
        error: guarded.value.message,
        outcomeKind: "none",
        outcomeAnswer: null,
      });
      emit();
      return "retryable-error";
    },
  };
  return store;
}
