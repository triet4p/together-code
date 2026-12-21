// OMP RPC observation wrapper for the live phone run.
//
// Mechanics follow the earlier real-bridge smoke driver: spawn
// `omp --mode rpc`, speak newline-JSON, correlate responses by id,
// append every received frame to a redacted JSONL trace under the run
// dir, and scrub loaded secret values from trace lines.
//
// BOUNDARY: RPC is observation (and the runbook's initial prompt), NOT
// TUI/composer proof. Evidence must record RPC as RPC. The idle-wake
// proof never injects a prompt to stand in for wake delivery.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { sleep } from "./rest.js";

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
  /** Driver-side record of every command sent (type + id only). */
  readonly sentCommands: Array<{ ts: string; type: string; id: string | null }> = [];

  private readonly child: ChildProcess;
  private readonly trace: WriteStream;
  private readonly secrets: string[];
  private readonly pending = new Map<string, PendingResponse>();
  private sendSeq = 0;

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
      const data = { ...((frame["data"] as Record<string, unknown> | undefined) ?? {}) };
      delete data["model"];
      delete data["systemPrompt"];
      delete data["dumpTools"];
      frame["data"] = data;
    }
    return {
      ts: record.ts,
      frame: JSON.parse(this.scrub(JSON.stringify(frame))) as Record<string, unknown>,
    };
  }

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
    fromIndex = 0,
  ): Promise<RpcFrameRecord | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = fromIndex; i < this.frames.length; i += 1) {
        const record = this.frames[i];
        if (record && pred(record)) return record;
      }
      if (Date.now() >= deadline || this.exited !== null) return null;
      await sleep(200);
    }
  }

  async waitReady(timeoutMs: number): Promise<boolean> {
    const hit = await this.waitForFrame((r) => r.frame["type"] === "ready", timeoutMs);
    return hit !== null;
  }

  frameIndex(): number {
    return this.frames.length;
  }

  /** Send a prompt; resolves with its prompt_result frame (bounded).
   *  Used only for the runbook's initial prompt / observation prompts —
   *  never to simulate an idle wake. */
  async prompt(message: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const id = this.nextId("p");
    this.send({ id, type: "prompt", message });
    const result = await this.waitForFrame(
      (r) => r.frame["type"] === "prompt_result" && r.frame["id"] === id,
      timeoutMs,
    );
    if (result === null) throw new Error(`timeout awaiting prompt_result for ${this.label}`);
    return result.frame;
  }

  /** Fire a prompt without awaiting it (long holds poll the DB meanwhile). */
  sendPrompt(message: string): string {
    const id = this.nextId("p");
    this.send({ id, type: "prompt", message });
    return id;
  }

  async awaitPromptResult(id: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const result = await this.waitForFrame(
      (r) => r.frame["type"] === "prompt_result" && r.frame["id"] === id,
      timeoutMs,
    );
    if (result === null) throw new Error(`timeout awaiting prompt_result ${id}`);
    return result.frame;
  }

  async getState(timeoutMs = 20_000): Promise<SessionState> {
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

  async abort(timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const id = this.nextId("ab");
    return this.request({ id, type: "abort" }, timeoutMs);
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

/** Force-kill exactly one pid (callers only pass pids they spawned). */
export async function killPid(pid: number): Promise<void> {
  if (pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore", timeout: 30_000 });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}
