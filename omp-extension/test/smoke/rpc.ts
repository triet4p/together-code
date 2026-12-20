// Real OMP RPC session driver for the integrated smoke run.
//
// Speaks the installed host's newline-JSON RPC protocol over a spawned
// `omp --mode rpc` process: prompts, get_state, new_session, compact and
// abort are the documented controls used here (verified against the
// installed build's RPC command types). Every received frame is appended
// to a redacted JSONL trace; secret values loaded by the driver are
// scrubbed from trace lines, and bulky state fields (model identity,
// system prompt, tool dumps) are dropped from get_state responses.

import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, readdirSync, readFileSync, statSync, type WriteStream } from "node:fs";
import path from "node:path";

export interface RpcFrameRecord {
  ts: string;
  frame: Record<string, unknown>;
}

export interface SessionState {
  sessionId: string;
  isStreaming: boolean;
  isSettled: boolean;
  isCompacting: boolean;
  messageCount: number;
  contextTokens: number | null;
}

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** Resolve the omp executable: explicit env first, then PATH lookup. */
export function findOmpBinary(env: Record<string, string | undefined>): string | null {
  const explicit = env["TC_SMOKE_OMP"] ?? env["OMP_BIN"];
  if (explicit !== undefined && explicit.trim() !== "") return explicit;
  const dirs = (env["PATH"] ?? "").split(process.platform === "win32" ? ";" : ":");
  const names = process.platform === "win32" ? ["omp.exe", "omp.cmd", "omp"] : ["omp"];
  for (const dir of dirs) {
    if (dir === "") continue;
    for (const name of names) {
      const candidate = `${dir.replace(/[\\/]+$/, "")}/${name}`;
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}


interface PendingResponse {
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class RpcSession {
  readonly label: string;
  readonly pid: number;
  readonly frames: RpcFrameRecord[] = [];
  readonly stderrLines: string[] = [];
  exited: { code: number | null; signal: string | null } | null = null;

  private readonly child: ChildProcess;
  private readonly trace: WriteStream;
  private readonly secrets: string[];
  private readonly pending = new Map<string, PendingResponse>();
  private sendSeq = 0;
  /** Driver-side record of every line written to this session's stdin. */
  readonly sentCommands: Array<{ ts: string; type: string; id: string | null }> = [];

  constructor(opts: {
    label: string;
    binary: string;
    args: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    tracePath: string;
    stderrPath: string;
    secrets: string[];
  }) {
    this.label = opts.label;
    this.secrets = opts.secrets.filter((s) => s.length >= 8);
    this.trace = createWriteStream(opts.tracePath, { flags: "a" });
    const stderrTrace = createWriteStream(opts.stderrPath, { flags: "a" });
    this.child = spawn(opts.binary, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.pid = this.child.pid ?? -1;
    let buffer = "";
    this.child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim() === "") continue;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const record: RpcFrameRecord = { ts: new Date().toISOString(), frame };
        this.frames.push(record);
        this.trace.write(`${JSON.stringify(this.redactRecord(record))}\n`);
        const id = typeof frame["id"] === "string" ? frame["id"] : null;
        if (frame["type"] === "response" && id !== null) {
          const pending = this.pending.get(id);
          if (pending !== undefined) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.resolve(frame);
          }
        }
      }
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = this.scrub(chunk.toString("utf8"));
      this.stderrLines.push(text);
      stderrTrace.write(text);
    });
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`omp exited (${code}/${signal}) awaiting response`));
      }
      this.pending.clear();
    });
  }

  private scrub(text: string): string {
    let out = text;
    for (const secret of this.secrets) out = out.split(secret).join("[redacted]");
    return out;
  }

  /** Trace copy with secret values scrubbed and bulky state fields dropped. */
  private redactRecord(record: RpcFrameRecord): RpcFrameRecord {
    const frame = { ...record.frame };
    if (frame["type"] === "response" && frame["command"] === "get_state") {
      const data = { ...(frame["data"] as Record<string, unknown> | undefined ?? {}) };
      delete data["model"];
      delete data["systemPrompt"];
      delete data["dumpTools"];
      frame["data"] = data;
    }
    return { ts: record.ts, frame: JSON.parse(this.scrub(JSON.stringify(frame))) as Record<string, unknown> };
  }

  /** Close trace streams; call after the child has exited. */
  finishTraces(): void {
    this.trace.end();
  }

  send(obj: Record<string, unknown>): void {
    const id = typeof obj["id"] === "string" ? obj["id"] : null;
    this.sentCommands.push({ ts: new Date().toISOString(), type: String(obj["type"] ?? ""), id });
    this.child.stdin?.write(`${JSON.stringify(obj)}\n`);
  }

  nextId(prefix: string): string {
    this.sendSeq += 1;
    return `${prefix}${this.sendSeq}`;
  }

  /** Send a command and await its correlated `response` frame. */
  async request(
    obj: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const id = typeof obj["id"] === "string" ? obj["id"] : null;
    if (id === null) throw new Error("request requires an id");
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`timeout awaiting response ${id} (${String(obj["type"])})`));
    }, timeoutMs);
    this.pending.set(id, { resolve, reject, timer });
    this.send(obj);
    return promise;
  }

  async waitForFrame(
    pred: (record: RpcFrameRecord) => boolean,
    timeoutMs: number,
    what: string,
    fromIndex = 0,
  ): Promise<RpcFrameRecord | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = fromIndex; i < this.frames.length; i++) {
        const record: RpcFrameRecord = this.frames[i]!;
        if (pred(record)) return record;
      }
      if (Date.now() >= deadline) {
        void what;
        return null;
      }
      if (this.exited !== null) return null;
      await sleep(200);
    }
  }

  async waitReady(timeoutMs: number): Promise<boolean> {
    const hit = await this.waitForFrame((r) => r.frame["type"] === "ready", timeoutMs, "ready");
    return hit !== null;
  }

  frameIndex(): number {
    return this.frames.length;
  }

  /** Send a prompt; resolves with its `prompt_result` frame (bounded). */
  async prompt(message: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const id = this.nextId("p");
    this.send({ id, type: "prompt", message });
    const result = await this.waitForFrame(
      (r) => r.frame["type"] === "prompt_result" && r.frame["id"] === id,
      timeoutMs,
      `prompt_result ${id}`,
    );
    if (result === null) throw new Error(`timeout awaiting prompt_result for ${this.label}`);
    return result.frame;
  }

  /** Fire a prompt without awaiting it (held waits poll the DB meanwhile). */
  sendPrompt(message: string): string {
    const id = this.nextId("p");
    this.send({ id, type: "prompt", message });
    return id;
  }

  async awaitPromptResult(id: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const result = await this.waitForFrame(
      (r) => r.frame["type"] === "prompt_result" && r.frame["id"] === id,
      timeoutMs,
      `prompt_result ${id}`,
    );
    if (result === null) throw new Error(`timeout awaiting prompt_result ${id}`);
    return result.frame;
  }

  async getState(timeoutMs = 20000): Promise<SessionState> {
    const id = this.nextId("gs");
    const frame = await this.request({ id, type: "get_state" }, timeoutMs);
    const data = (frame["data"] ?? {}) as Record<string, unknown>;
    const usage = (data["contextUsage"] ?? {}) as Record<string, unknown>;
    return {
      sessionId: String(data["sessionId"] ?? ""),
      isStreaming: data["isStreaming"] === true,
      isSettled: data["isSettled"] === true,
      isCompacting: data["isCompacting"] === true,
      messageCount: typeof data["messageCount"] === "number" ? data["messageCount"] : -1,
      contextTokens: typeof usage["tokens"] === "number" ? usage["tokens"] : null,
    };
  }

  /** Graceful stdin close, bounded; then a pid-scoped force kill if needed. */
  async close(timeoutMs: number): Promise<{ code: number | null; signal: string | null }> {
    if (this.exited === null) {
      try {
        this.child.stdin?.end();
      } catch {
        /* stdin already gone */
      }
      const deadline = Date.now() + timeoutMs;
      while (this.exited === null && Date.now() < deadline) await sleep(200);
    }
    if (this.exited === null && this.pid > 0) {
      await killPid(this.pid);
      const deadline = Date.now() + timeoutMs;
      while (this.exited === null && Date.now() < deadline) await sleep(200);
    }
    this.finishTraces();
    return this.exited ?? { code: null, signal: "timeout" };
  }
}

/** Force-kill exactly one pid (the driver only ever passes pids it spawned/read from its own daemon endpoint). */
export async function killPid(pid: number): Promise<void> {
  if (pid <= 0) return;
  if (process.platform === "win32") {
    const { promise, resolve } = Promise.withResolvers<void>();
    const killer = spawn("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("exit", () => resolve());
    killer.on("error", () => resolve());
    await promise;
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  await sleep(300);
}

/* ---- transcript extraction helpers (operate on recorded frames) ---- */

/**
 * One `tc_*` tool execution as seen in the RPC transcript. This host
 * bridges extension tools through its `eval` tool
 * (`await tool.tc_task_get({...})` inside the eval code) or through its
 * `bash` tool (`tc_task_get -j '{...}'` command lines), so direct,
 * eval-bridged, and bash-bridged invocations are all normalized here.
 */
export interface TcCall {
  index: number;
  endIndex: number | null;
  ts: string;
  endTs: string | null;
  name: string;
  code: string;
  hasTaskId: boolean;
  resultText: string;
}

export function tcCallsSince(session: RpcSession, fromIndex: number, toIndex?: number): TcCall[] {
  const end = toIndex ?? session.frames.length;
  const calls: TcCall[] = [];
  const byToolCallId = new Map<string, TcCall>();
  for (let i = fromIndex; i < end && i < session.frames.length; i++) {
    const record = session.frames[i]!;
    const frame = record.frame;
    if (frame["type"] === "tool_execution_start") {
      const toolName = String(frame["toolName"] ?? "");
      const args = (frame["args"] ?? {}) as Record<string, unknown>;
      const code = typeof args["code"] === "string" ? args["code"] : "";
      const command = typeof args["command"] === "string" ? args["command"] : "";
      const evalMatch = /tool\.(tc_[a-z_]+)\s*\(/.exec(code);
      const bashMatch = /(?:^|[\n;|&]\s*)(tc_[a-z_]+)\b/.exec(command);
      const name = toolName.startsWith("tc_") ? toolName : evalMatch?.[1] ?? bashMatch?.[1] ?? null;
      if (name !== null) {
        const call: TcCall = {
          index: i, endIndex: null, ts: record.ts, endTs: null, name,
          code: toolName.startsWith("tc_") ? JSON.stringify(args) : code !== "" ? code : command,
          hasTaskId: code.includes("task_id") || command.includes("task_id") || args["task_id"] !== undefined,
          resultText: "",
        };
        calls.push(call);
        byToolCallId.set(String(frame["toolCallId"] ?? ""), call);
      }
    } else if (frame["type"] === "tool_execution_end") {
      const call = byToolCallId.get(String(frame["toolCallId"] ?? ""));
      if (call !== undefined) {
        call.endIndex = i;
        call.endTs = record.ts;
        call.resultText = textContent(frame["result"]);
      }
    }
  }
  return calls;
}

export interface ToolCallRecord {
  index: number;
  ts: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  resultText: string | null;
  endIndex: number | null;
}

export function toolCallsSince(session: RpcSession, fromIndex: number, toIndex?: number): ToolCallRecord[] {
  const end = toIndex ?? session.frames.length;
  const calls: ToolCallRecord[] = [];
  const byId = new Map<string, ToolCallRecord>();
  for (let i = fromIndex; i < end && i < session.frames.length; i++) {
    const record = session.frames[i]!;
    const frame = record.frame;
    if (frame["type"] === "tool_execution_start") {
      const call: ToolCallRecord = {
        index: i,
        ts: record.ts,
        toolCallId: String(frame["toolCallId"] ?? ""),
        toolName: String(frame["toolName"] ?? ""),
        args: (frame["args"] ?? {}) as Record<string, unknown>,
        resultText: null,
        endIndex: null,
      };
      calls.push(call);
      byId.set(call.toolCallId, call);
    } else if (frame["type"] === "tool_execution_end") {
      const call = byId.get(String(frame["toolCallId"] ?? ""));
      if (call !== undefined) {
        call.endIndex = i;
        call.resultText = textContent(frame["result"]);
      }
    }
  }
  return calls;
}

/** Concatenated text parts of a message/result content value. */
export function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "object" && part !== null) {
          const text = (part as Record<string, unknown>)["text"];
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .join("");
  }
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const text = obj["text"];
    if (typeof text === "string") return text;
    if (Array.isArray(obj["content"])) return textContent(obj["content"]);
    return "";
  }
  return "";
}

export interface MessageRecord {
  index: number;
  ts: string;
  role: string;
  text: string;
  attribution: string | null;
}

/** Completed messages (message_end) in a frame range. */
export function messagesSince(session: RpcSession, fromIndex: number, toIndex?: number): MessageRecord[] {
  const end = toIndex ?? session.frames.length;
  const out: MessageRecord[] = [];
  for (let i = fromIndex; i < end && i < session.frames.length; i++) {
    const record = session.frames[i]!;
    if (record.frame["type"] !== "message_end") continue;
    const message = (record.frame["message"] ?? {}) as Record<string, unknown>;
    out.push({
      index: i,
      ts: record.ts,
      role: String(message["role"] ?? ""),
      text: textContent(message["content"]),
      attribution: typeof message["attribution"] === "string" ? message["attribution"] : null,
    });
  }
  return out;
}

/** Last assistant text in a frame range (final-answer extraction). */
export function lastAssistantText(session: RpcSession, fromIndex: number, toIndex?: number): string {
  const messages = messagesSince(session, fromIndex, toIndex).filter(
    (m) => m.role === "assistant" && m.text.trim() !== "",
  );
  return messages.length > 0 ? messages[messages.length - 1]!.text : "";
}

/** Frame-type inventory over a range, for zero-model-hold assertions. */
export function frameTypeInventory(session: RpcSession, fromIndex: number, toIndex?: number): Record<string, number> {
  const end = toIndex ?? session.frames.length;
  const inventory: Record<string, number> = {};
  for (let i = fromIndex; i < end && i < session.frames.length; i++) {
    const type = String(session.frames[i]!.frame["type"] ?? "?");
    inventory[type] = (inventory[type] ?? 0) + 1;
  }
  return inventory;
}

export function registeredLogCount(session: RpcSession, sessionId: string): number {
  let count = 0;
  for (const chunk of session.stderrLines) {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.includes("session registered") && line.includes(sessionId)) count += 1;
    }
  }
  return count;
}

export function readSessionFiles(sessionDir: string): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl") && statSync(full).size < 8_000_000) {
        out.push({ file: full, text: readFileSync(full, "utf8") });
      }
    }
  };
  walk(sessionDir);
  return out;
}
