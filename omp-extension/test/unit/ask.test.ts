import { describe, expect, it } from "vitest";
import {
  DaemonHttpError,
  type CreateQuestionBody,
  type QuestionRow,
  type RequestCallOptions,
  type WaitQuestionBody,
  type WaitQuestionResponse,
} from "../../src/daemon/client.js";
import { TcAsk, type AskIdentity, type AskTransport } from "../../src/tools/ask.js";
import { TcToolError } from "../../src/tools/service.js";

const WS = "11111111-2222-3333-4444-555555555555";
const SESSION = "ask-test-session";

function makeRow(over: Partial<QuestionRow> = {}): QuestionRow {
  return {
    id: 42,
    workspace_id: WS,
    asking_agent_id: SESSION,
    session_id: SESSION,
    prompt: "which option?",
    status: "pending",
    answer: null,
    timeout_at: null,
    answered_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

type WaitMode = "answered" | "timed_out" | "pending" | "hold" | "fail";

class FakeAskTransport implements AskTransport {
  creates: CreateQuestionBody[] = [];
  waits: { id: number; body: WaitQuestionBody }[] = [];
  gets: number[] = [];
  waitSignals: (AbortSignal | undefined)[] = [];
  waitMode: WaitMode = "answered";
  answer = "the blue one";
  row: QuestionRow = makeRow();
  waitStarted: Promise<void>;
  private resolveWaitStarted: () => void = () => undefined;

  constructor() {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waitStarted = promise;
    this.resolveWaitStarted = resolve;
  }

  async createQuestion(body: CreateQuestionBody, _opts: RequestCallOptions = {}): Promise<QuestionRow> {
    this.creates.push(body);
    return this.row;
  }

  async waitQuestion(
    id: number,
    body: WaitQuestionBody = {},
    opts: RequestCallOptions = {},
  ): Promise<WaitQuestionResponse> {
    this.waits.push({ id, body });
    this.waitSignals.push(opts.signal);
    this.resolveWaitStarted();
    if (this.waitMode === "answered") {
      return {
        question_id: id,
        status: "answered",
        answer: this.answer,
        question: makeRow({
          status: "answered",
          answer: this.answer,
          answered_at: "2026-01-01T00:01:00Z",
        }),
      };
    }
    if (this.waitMode === "timed_out") {
      return { question_id: id, status: "timed_out", question: this.row };
    }
    if (this.waitMode === "pending") {
      return { question_id: id, status: "pending" };
    }
    if (this.waitMode === "fail") {
      throw new DaemonHttpError(502, "wait question", "upstream request failed");
    }
    // hold: never resolves until the forwarded signal aborts.
    const parked = Promise.withResolvers<never>();
    const onAbort = () =>
      parked.reject(Object.assign(new Error("request aborted by caller signal"), { name: "AbortError" }));
    if (opts.signal?.aborted === true) {
      onAbort();
    } else {
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    }
    return parked.promise;
  }

  async getQuestion(id: number): Promise<QuestionRow> {
    this.gets.push(id);
    return this.row;
  }

  countCreateAndWait(): { creates: number; waits: number } {
    return { creates: this.creates.length, waits: this.waits.length };
  }
}

function askFor(
  fake: FakeAskTransport,
  identity: AskIdentity | null = { sessionId: SESSION, role: "main" },
  onTransportResolve?: () => void,
): TcAsk {
  return new TcAsk(
    async () => {
      onTransportResolve?.();
      return fake;
    },
    () => identity,
  );
}

describe("tc_ask happy path: one create + one held wait", () => {
  it("passes the answer through with exactly one create and one wait", async () => {
    const fake = new FakeAskTransport();
    const tcAsk = askFor(fake);
    const out = await tcAsk.ask({ prompt: "which option?" });
    expect(out.status).toBe("answered");
    expect(out.questionId).toBe(42);
    expect(out.answer).toBe("the blue one");
    expect(fake.countCreateAndWait()).toEqual({ creates: 1, waits: 1 });
    expect(fake.creates[0]).toEqual({
      prompt: "which option?",
      asking_agent_id: SESSION,
      session_id: SESSION,
    });
    // No per-wait timeout override: the stored deadline governs.
    expect(fake.waits[0]).toEqual({ id: 42, body: {} });
    expect(fake.gets).toEqual([]);
  });

  it("stores timeout_ms on create only, and wait still uses the stored deadline", async () => {
    const fake = new FakeAskTransport();
    fake.waitMode = "timed_out";
    const tcAsk = askFor(fake);
    const out = await tcAsk.ask({ prompt: "quick?", timeoutMs: 1500 });
    expect(out.status).toBe("timed_out");
    expect(out.answer).toBeUndefined();
    expect(fake.creates[0]?.timeout_ms).toBe(1500);
    expect(fake.waits[0]?.body).toEqual({});
    expect(fake.countCreateAndWait()).toEqual({ creates: 1, waits: 1 });
  });

  it("passes the shutdown pending shape through without a duplicate create", async () => {
    const fake = new FakeAskTransport();
    fake.waitMode = "pending";
    const tcAsk = askFor(fake);
    const out = await tcAsk.ask({ prompt: "held?" });
    expect(out).toEqual({ status: "pending", questionId: 42 });
    expect(fake.countCreateAndWait()).toEqual({ creates: 1, waits: 1 });
  });

  it("surfaces a wait failure distinctly and never creates a second question", async () => {
    const fake = new FakeAskTransport();
    fake.waitMode = "fail";
    const tcAsk = askFor(fake);
    const err = await tcAsk.ask({ prompt: "held?" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TcToolError);
    expect((err as TcToolError).kind).toBe("upstream");
    expect(fake.countCreateAndWait()).toEqual({ creates: 1, waits: 1 });
  });
});

describe("tc_ask pre-flight refusals (zero daemon calls)", () => {
  it("refuses subagents with tc_block guidance before resolving transport", async () => {
    const fake = new FakeAskTransport();
    let transportResolved = 0;
    const tcAsk = askFor(fake, { sessionId: SESSION, role: "subagent" }, () => {
      transportResolved++;
    });
    const err = await tcAsk.ask({ prompt: "owner?" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TcToolError);
    expect((err as TcToolError).kind).toBe("validation");
    expect((err as TcToolError).preflight).toBe(true);
    expect((err as TcToolError).message).toContain("tc_block");
    expect(transportResolved).toBe(0);
    expect(fake.countCreateAndWait()).toEqual({ creates: 0, waits: 0 });
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses invalid timeout_ms %s with zero calls", async (timeoutMs) => {
    const fake = new FakeAskTransport();
    let transportResolved = 0;
    const tcAsk = askFor(fake, undefined, () => {
      transportResolved++;
    });
    const err = await tcAsk.ask({ prompt: "owner?", timeoutMs }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TcToolError);
    expect((err as TcToolError).kind).toBe("validation");
    expect((err as TcToolError).preflight).toBe(true);
    expect(transportResolved).toBe(0);
    expect(fake.countCreateAndWait()).toEqual({ creates: 0, waits: 0 });
  });

  it("refuses an empty prompt with zero calls", async () => {
    const fake = new FakeAskTransport();
    const tcAsk = askFor(fake);
    const err = await tcAsk.ask({ prompt: "   " }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TcToolError);
    expect((err as TcToolError).kind).toBe("validation");
    expect(fake.countCreateAndWait()).toEqual({ creates: 0, waits: 0 });
  });
});

describe("tc_ask abort coupling", () => {
  it("settles promptly as cancelled when the signal aborts mid-wait", async () => {
    const fake = new FakeAskTransport();
    fake.waitMode = "hold";
    const tcAsk = askFor(fake);
    const controller = new AbortController();
    const started = Date.now();
    const pending = tcAsk.execute("call-abort", { prompt: "held?" }, controller.signal);
    await fake.waitStarted;
    // The caller's signal is forwarded into the held request.
    expect(fake.waitSignals[0]).toBe(controller.signal);
    controller.abort();
    const res = await pending;
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2_000);
    expect(res.details?.["status"]).toBe("cancelled");
    expect(res.details?.["question_id"]).toBe(42);
    expect(JSON.parse(res.content[0]?.text ?? "{}")).toMatchObject({
      status: "cancelled",
      question_id: 42,
    });
    expect(fake.countCreateAndWait()).toEqual({ creates: 1, waits: 1 });
  });

  it("returns cancelled with zero calls when the signal is already aborted", async () => {
    const fake = new FakeAskTransport();
    const tcAsk = askFor(fake);
    const controller = new AbortController();
    controller.abort();
    const out = await tcAsk.ask({ prompt: "held?" }, controller.signal);
    expect(out).toEqual({ status: "cancelled", questionId: null });
    expect(fake.countCreateAndWait()).toEqual({ creates: 0, waits: 0 });
  });
});
