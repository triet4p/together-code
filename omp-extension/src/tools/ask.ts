// Blocking owner question through the daemon question lifecycle.
//
// One tool call creates exactly one pending question row and then
// holds exactly one wait request for it inside the daemon — the
// asking turn stays in this single tool execution, so no model
// request runs while waiting. The answer arrives out of band (there
// is deliberately no daemon answer endpoint); the daemon reports
// only what a fresh row read shows. There is no retry and no poll
// loop here: a failed create or wait surfaces distinctly and never
// creates a duplicate question, and GET /questions/{id} stays an
// evidence/recovery read for callers, never a waiting mechanism.

import {
  isAbortError,
  type CreateQuestionBody,
  type QuestionRow,
  type RequestCallOptions,
  type WaitQuestionBody,
  type WaitQuestionResponse,
} from "../daemon/client.js";
import type { ToolResultLike } from "../types.js";
import { classifyTcToolError, TcToolError } from "./service.js";

/** The daemon question surface the ask operation needs (DaemonClient satisfies it). */
export interface AskTransport {
  createQuestion(body: CreateQuestionBody, opts?: RequestCallOptions): Promise<QuestionRow>;
  waitQuestion(
    id: number,
    body?: WaitQuestionBody,
    opts?: RequestCallOptions,
  ): Promise<WaitQuestionResponse>;
  getQuestion(id: number): Promise<QuestionRow>;
}

/** Asking identity from the session binding, read without any daemon call. */
export interface AskIdentity {
  sessionId: string;
  role: string;
}

export interface AskInput {
  prompt: string;
  /** Optional positive deadline in milliseconds, stored on the row at create. */
  timeoutMs?: number;
}

export type AskResultStatus = "answered" | "timed_out" | "pending" | "cancelled";

export interface AskResult {
  status: AskResultStatus;
  questionId: number | null;
  answer?: string;
  question?: QuestionRow;
}

// The daemon accepts int64 millisecond counts; anything beyond this
// overflows its duration conversion and is rejected pre-flight.
const MAX_TIMEOUT_MS = Math.floor((2 ** 63 - 1) / 1_000_000);

function requirePrompt(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TcToolError("validation", "prompt is required and must not be empty", {
      preflight: true,
    });
  }
  return value.trim();
}

function requireTimeoutMs(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new TcToolError("validation", "timeout_ms must be a positive integer", {
      preflight: true,
    });
  }
  return value;
}

function requireMainIdentity(identity: AskIdentity | null): AskIdentity {
  if (identity === null) {
    throw new TcToolError(
      "validation",
      "tc_ask: no active session binding (session_start has not run)",
      { preflight: true },
    );
  }
  if (identity.role !== "main") {
    throw new TcToolError(
      "validation",
      "tc_ask is main-session only: subagents must report the blocker via tc_block instead of asking the owner directly",
      { preflight: true },
    );
  }
  return identity;
}

/**
 * Races a transport call against the caller's abort signal so the
 * tool settles promptly on abort even if the transport is slow to
 * unwind; the signal is still forwarded so the HTTP request itself
 * is cancelled. The loser promise's later rejection is swallowed.
 */
async function withAbort<T>(run: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return run;
  run.catch(() => undefined);
  if (signal.aborted) {
    throw Object.assign(new Error("request aborted by caller signal"), { name: "AbortError" });
  }
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void =>
    reject(Object.assign(new Error("request aborted by caller signal"), { name: "AbortError" }));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([run, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export class TcAsk {
  private readonly getTransport: () => Promise<AskTransport>;
  private readonly getIdentity: () => AskIdentity | null;

  constructor(
    getTransport: () => Promise<AskTransport>,
    getIdentity: () => AskIdentity | null,
  ) {
    this.getTransport = getTransport;
    this.getIdentity = getIdentity;
  }

  private async transport(operation: string): Promise<AskTransport> {
    try {
      return await this.getTransport();
    } catch (err) {
      throw classifyTcToolError(err, operation);
    }
  }

  /**
   * Create one question and hold one wait for it. Outcomes stay
   * distinct: `answered` carries the daemon-read answer text,
   * `timed_out` is the stored deadline expiring with no answer,
   * `pending` is the daemon-shutdown interruption shape (never an
   * answer or a timeout), and `cancelled` is a local abort of the
   * held turn — the question row is left untouched in every case
   * and no second question is ever created here.
   */
  async ask(input: AskInput, signal?: AbortSignal): Promise<AskResult> {
    // Pre-flight refusals run before the transport is even resolved,
    // so a refused call makes zero daemon requests.
    const identity = requireMainIdentity(this.getIdentity());
    const prompt = requirePrompt(input.prompt);
    const timeoutMs = requireTimeoutMs(input.timeoutMs);
    if (signal?.aborted === true) {
      return { status: "cancelled", questionId: null };
    }

    const transport = await this.transport("ask question");
    const body: CreateQuestionBody = {
      prompt,
      asking_agent_id: identity.sessionId,
      session_id: identity.sessionId,
      ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
    };

    let created: QuestionRow;
    try {
      created = await withAbort(
        transport.createQuestion(body, signal !== undefined ? { signal } : {}),
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        return { status: "cancelled", questionId: null };
      }
      throw classifyTcToolError(err, "create question");
    }
    const questionId = created.id;

    let waited: WaitQuestionResponse;
    try {
      // One held wait, no per-request timeout override: the daemon
      // applies the deadline stored on the row at create time.
      waited = await withAbort(
        transport.waitQuestion(questionId, {}, signal !== undefined ? { signal } : {}),
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        return { status: "cancelled", questionId };
      }
      throw classifyTcToolError(err, "wait question");
    }

    if (waited.status === "answered") {
      const answer = waited.answer ?? waited.question?.answer ?? null;
      if (answer === null || answer.trim() === "") {
        throw new TcToolError(
          "upstream",
          "wait question: daemon reported answered without answer text",
          { status: 502 },
        );
      }
      return {
        status: "answered",
        questionId,
        answer,
        ...(waited.question !== undefined ? { question: waited.question } : {}),
      };
    }
    if (waited.status === "timed_out") {
      return {
        status: "timed_out",
        questionId,
        ...(waited.question !== undefined ? { question: waited.question } : {}),
      };
    }
    if (waited.status === "pending") {
      // Daemon shutdown interruption: surfaced as-is, never mapped
      // to an answer or a timeout, and never a reason to re-ask.
      return { status: "pending", questionId };
    }
    throw new TcToolError("upstream", `wait question: unexpected daemon status ${JSON.stringify(waited.status)}`, {
      status: 502,
    });
  }

  /** Tool execution entry: the OMP abort signal cancels the held wait. */
  async execute(
    _toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal | null,
  ): Promise<ToolResultLike> {
    const p = params ?? {};
    const timeoutRaw = p["timeout_ms"];
    const outcome = await this.ask(
      {
        prompt: typeof p["prompt"] === "string" ? p["prompt"] : "",
        ...(typeof timeoutRaw === "number" ? { timeoutMs: timeoutRaw } : {}),
        ...(timeoutRaw !== undefined && typeof timeoutRaw !== "number"
          ? { timeoutMs: Number.NaN }
          : {}),
      },
      signal ?? undefined,
    );
    const payload: Record<string, unknown> = {
      status: outcome.status,
      question_id: outcome.questionId,
      ...(outcome.answer !== undefined ? { answer: outcome.answer } : {}),
      ...(outcome.question !== undefined ? { question: outcome.question } : {}),
    };
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      details: payload,
    };
  }
}
