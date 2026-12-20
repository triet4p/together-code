// Controlled upstream fixture: an in-memory PostgREST/Realtime double
// on loopback that the REAL daemon binary talks to during integration
// tests. No live credentials and no cloud service are involved; the
// daemon is pointed here with synthetic env values.
//
// Wire surface implemented (mirroring the daemon's own clients):
//   - PostgREST under /rest/v1/<table>: GET list with eq filters,
//     limit, (updated_at,id) ordering and the `or` cursor filter the
//     reconciliation poller uses; POST insert and agents upsert by
//     on_conflict; PATCH by eq filters. `return=representation`
//     answers the affected rows as a JSON array; `return=minimal`
//     answers 204.
//   - Phoenix Realtime at /realtime/v1/websocket: phx_join ->
//     phx_reply ok carrying per-table subscription ids, heartbeat ->
//     phx_reply ok, and postgres_changes pushes for every row
//     mutation (API writes and test seeding alike) in the
//     data-wrapped shape the daemon parser accepts.
//
// Every request is recorded (method, table, query, parsed body,
// Prefer) so tests can assert exactly what the daemon sent upstream —
// in particular that mutation bodies carry metadata columns only.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

export type Row = Record<string, unknown>;

export interface RecordedRequest {
  method: string;
  table: string;
  query: Record<string, string>;
  body: Row | null;
  prefer: string;
}

type FaultPredicate = (req: RecordedRequest) => number | null;

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface WsClient {
  socket: Socket;
  topic: string | null;
  subs: Map<string, number>;
  buffer: Buffer;
  fragments: Buffer[];
}

export class FakeUpstream {
  url = "";
  private readonly server: Server;
  private readonly tables = new Map<string, Row[]>();
  private readonly counters = new Map<string, number>();
  private readonly recorded: RecordedRequest[] = [];
  private readonly clients = new Set<WsClient>();
  private fault: FaultPredicate | null = null;
  private lastTsMs = 0;
  private joinWaiters: Array<() => void> = [];
  joinedTopics: string[] = [];

  private constructor(server: Server, url: string) {
    this.server = server;
    this.url = url;
  }

  static async start(): Promise<FakeUpstream> {
    const upstreamRef: { self: FakeUpstream | null } = { self: null };
    const server = createServer((req, res) => {
      upstreamRef.self?.handleHttp(req, res);
    });
    server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
      upstreamRef.self?.handleUpgrade(req, socket);
    });
    const upstream = new FakeUpstream(server, "");
    upstreamRef.self = upstream;
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    const port = (server.address() as AddressInfo).port;
    upstream.url = `http://127.0.0.1:${port}`;
    return upstream;
  }

  async close(): Promise<void> {
    for (const client of this.clients) client.socket.destroy();
    this.clients.clear();
    const closed = Promise.withResolvers<void>();
    this.server.close(() => closed.resolve());
    await closed.promise;
  }

  // --- test-facing store access -------------------------------------------

  rows(table: string): Row[] {
    return (this.tables.get(table) ?? []).map((r) => ({ ...r }));
  }

  row(table: string, id: number): Row | undefined {
    return this.rows(table).find((r) => Number(r["id"]) === id);
  }

  requests(): RecordedRequest[] {
    return [...this.recorded];
  }

  requestsFor(method: string, table: string): RecordedRequest[] {
    return this.recorded.filter((r) => r.method === method && r.table === table);
  }

  clearRequests(): void {
    this.recorded.length = 0;
  }

  /** Fail matching upstream requests with the given HTTP status. */
  setFault(predicate: FaultPredicate | null): void {
    this.fault = predicate;
  }

  /** Insert a row directly (test seeding); emits a Realtime INSERT. */
  seed(table: string, fields: Row): Row {
    const row = this.insertRow(table, fields);
    this.emitChange("INSERT", table, row);
    return { ...row };
  }

  /** Patch a stored row directly (test seeding); emits UPDATE. */
  updateRow(table: string, id: number, patch: Row): Row {
    const stored = this.tableRows(table).find((r) => Number(r["id"]) === id);
    if (stored === undefined) throw new Error(`fake upstream: no ${table} row ${id}`);
    Object.assign(stored, patch);
    stored["updated_at"] = this.nowIso();
    this.emitChange("UPDATE", table, stored);
    return { ...stored };
  }

  /** Resolve once a Realtime subscriber has joined (or immediately). */
  async waitForJoin(timeoutMs = 10_000): Promise<void> {
    if (this.joinedTopics.length > 0) return;
    const joined = Promise.withResolvers<void>();
    const timer = setTimeout(
      () => joined.reject(new Error("fake upstream: no realtime join in time")),
      timeoutMs,
    );
    this.joinWaiters.push(() => {
      clearTimeout(timer);
      joined.resolve();
    });
    await joined.promise;
  }

  // --- PostgREST -----------------------------------------------------------

  private tableRows(table: string): Row[] {
    let rows = this.tables.get(table);
    if (rows === undefined) {
      rows = [];
      this.tables.set(table, rows);
    }
    return rows;
  }

  private nowIso(): string {
    const now = Date.now();
    this.lastTsMs = Math.max(now, this.lastTsMs + 1);
    return new Date(this.lastTsMs).toISOString();
  }

  private insertRow(table: string, body: Row): Row {
    const now = this.nowIso();
    // Column defaults the real schema would supply (status enums start
    // pending/online-shaped, nullable columns start null).
    const defaults: Row =
      table === "questions"
        ? { status: "pending", answer: null, timeout_at: null, answered_at: null }
        : table === "inbox"
          ? { status: "pending", delivered_at: null, acked_at: null }
          : table === "tasks"
            ? {
                plan_id: null,
                assignee_agent_id: null,
                blocked_reason: null,
                blocked_next_action: null,
                evidence_link: null,
                evidence_ref_id: null,
                evidence_digest: null,
              }
            : {};
    const row: Row = { created_at: now, updated_at: now, ...defaults, ...body };
    if (table === "workspaces") {
      row["id"] ??= body["id"];
    } else if (row["id"] === undefined) {
      const next = (this.counters.get(table) ?? 0) + 1;
      this.counters.set(table, next);
      row["id"] = next;
    }
    this.tableRows(table).push(row);
    return row;
  }

  private matchesEq(row: Row, query: Record<string, string>): boolean {
    for (const [column, raw] of Object.entries(query)) {
      if (column === "limit" || column === "order" || column === "or" || column === "on_conflict") continue;
      if (!raw.startsWith("eq.")) continue;
      const expected = raw.slice(3).replace(/^"|"$/g, "");
      const actual = row[column];
      if (actual === null || actual === undefined) return false;
      if (String(actual) !== expected) return false;
    }
    return true;
  }

  private matchesOr(row: Row, orValue: string): boolean {
    const gt = /updated_at\.gt\.([^,)]+)/.exec(orValue)?.[1];
    const eq = /updated_at\.eq\.([^,)]+)/.exec(orValue)?.[1];
    const idGt = /id\.gt\.(\d+)/.exec(orValue)?.[1];
    const updatedMs = Date.parse(String(row["updated_at"] ?? ""));
    if (gt !== undefined && updatedMs > Date.parse(gt)) return true;
    if (eq !== undefined && idGt !== undefined) {
      return updatedMs === Date.parse(eq) && Number(row["id"]) > Number(idGt);
    }
    return false;
  }

  private select(table: string, query: Record<string, string>): Row[] {
    let rows = this.tableRows(table).filter((r) => this.matchesEq(r, query));
    const orValue = query["or"];
    if (orValue !== undefined) rows = rows.filter((r) => this.matchesOr(r, orValue));
    if (query["order"] !== undefined) {
      rows = [...rows].sort((a, b) => {
        const byTime = Date.parse(String(a["updated_at"] ?? "")) - Date.parse(String(b["updated_at"] ?? ""));
        return byTime !== 0 ? byTime : Number(a["id"] ?? 0) - Number(b["id"] ?? 0);
      });
    }
    const limit = Number(query["limit"] ?? "");
    if (Number.isInteger(limit) && limit > 0) rows = rows.slice(0, limit);
    return rows;
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const table = decodeURIComponent(url.pathname.replace(/^\/rest\/v1\//, ""));
      const query: Record<string, string> = {};
      for (const [k, v] of url.searchParams) query[k] = v;
      const method = req.method ?? "GET";
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Row | null = null;
      if (rawBody !== "") {
        try {
          const parsed: unknown = JSON.parse(rawBody);
          body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Row) : null;
        } catch {
          body = null;
        }
      }
      const prefer = String(req.headers["prefer"] ?? "");
      const recorded: RecordedRequest = { method, table, query, body, prefer };
      this.recorded.push(recorded);

      const faultStatus = this.fault?.(recorded) ?? null;
      if (faultStatus !== null) {
        this.sendJson(res, faultStatus, { message: "fault injected by fixture" });
        return;
      }

      if (!url.pathname.startsWith("/rest/v1/")) {
        this.sendJson(res, 404, { message: "unknown path" });
        return;
      }

      if (method === "GET") {
        this.sendJson(res, 200, this.select(table, query));
        return;
      }

      if (method === "POST") {
        const input = body ?? {};
        const conflict = query["on_conflict"];
        if (conflict !== undefined) {
          const keys = conflict.split(",").map((k) => k.trim());
          const existing = this.tableRows(table).find((r) => keys.every((k) => String(r[k]) === String(input[k])));
          if (existing !== undefined) {
            Object.assign(existing, input);
            existing["updated_at"] = this.nowIso();
            this.emitChange("UPDATE", table, existing);
            this.respondRows(res, prefer, 200, [existing]);
            return;
          }
        }
        const row = this.insertRow(table, input);
        this.emitChange("INSERT", table, row);
        this.respondRows(res, prefer, 201, [row]);
        return;
      }

      if (method === "PATCH") {
        const matched = this.select(table, query);
        const patch = body ?? {};
        for (const row of matched) {
          Object.assign(row, patch);
          row["updated_at"] = this.nowIso();
        }
        for (const row of matched) this.emitChange("UPDATE", table, row);
        this.respondRows(res, prefer, 200, matched);
        return;
      }

      this.sendJson(res, 405, { message: "method not supported by fixture" });
    })().catch(() => {
      if (!res.headersSent) this.sendJson(res, 500, { message: "fixture error" });
    });
  }

  private respondRows(res: ServerResponse, prefer: string, status: number, rows: Row[]): void {
    if (prefer.includes("return=minimal")) {
      res.writeHead(204);
      res.end();
      return;
    }
    this.sendJson(res, status, rows.map((r) => ({ ...r })));
  }

  private sendJson(res: ServerResponse, status: number, value: unknown): void {
    const text = JSON.stringify(value);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(text);
  }

  // --- Realtime (Phoenix over WebSocket) -----------------------------------

  private handleUpgrade(req: IncomingMessage, socket: Socket): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/realtime/v1/websocket") {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || key === "") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const client: WsClient = { socket, topic: null, subs: new Map(), buffer: Buffer.alloc(0), fragments: [] };
    this.clients.add(client);
    socket.on("data", (chunk: Buffer) => this.onWsData(client, chunk));
    socket.on("close", () => this.clients.delete(client));
    socket.on("error", () => this.clients.delete(client));
  }

  private onWsData(client: WsClient, chunk: Buffer): void {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    for (;;) {
      const frame = this.readFrame(client.buffer);
      if (frame === null) return;
      client.buffer = frame.rest;
      if (frame.opcode === 0x8) {
        client.socket.end();
        return;
      }
      if (frame.opcode === 0x9) {
        this.sendFrame(client, 0xa, frame.payload);
        continue;
      }
      if (frame.opcode === 0xa) continue;
      client.fragments.push(frame.payload);
      if (!frame.fin) continue;
      const text = Buffer.concat(client.fragments).toString("utf8");
      client.fragments = [];
      this.onWsMessage(client, text);
    }
  }

  private readFrame(buffer: Buffer): { fin: boolean; opcode: number; payload: Buffer; rest: Buffer } | null {
    if (buffer.length < 2) return null;
    const fin = (buffer[0] as number) >= 0x80;
    const opcode = (buffer[0] as number) & 0x0f;
    const masked = (buffer[1] as number) >= 0x80;
    let length = (buffer[1] as number) & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < offset + 2) return null;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) return null;
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }
    let maskKey: Buffer | null = null;
    if (masked) {
      if (buffer.length < offset + 4) return null;
      maskKey = buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buffer.length < offset + length) return null;
    let payload = Buffer.from(buffer.subarray(offset, offset + length));
    if (maskKey !== null) {
      const key = maskKey;
      payload = Buffer.from(payload.map((byte, i) => byte ^ (key[i % 4] as number)));
    }
    return { fin, opcode, payload, rest: Buffer.from(buffer.subarray(offset + length)) };
  }

  private sendFrame(client: WsClient, opcode: number, payload: Buffer): void {
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    client.socket.write(Buffer.concat([header, payload]));
  }

  private sendWs(client: WsClient, message: Row): void {
    this.sendFrame(client, 0x1, Buffer.from(JSON.stringify(message), "utf8"));
  }

  private onWsMessage(client: WsClient, text: string): void {
    let msg: Row;
    try {
      msg = JSON.parse(text) as Row;
    } catch {
      return;
    }
    const topic = String(msg["topic"] ?? "");
    const event = String(msg["event"] ?? "");
    const ref = msg["ref"];
    if (event === "phx_join") {
      client.topic = topic;
      const payload = (msg["payload"] ?? {}) as Row;
      const config = (payload["config"] ?? {}) as Row;
      const changes = (Array.isArray(config["postgres_changes"]) ? config["postgres_changes"] : []) as Row[];
      const subs: Row[] = changes.map((change, i) => {
        const id = 1000 + i;
        client.subs.set(String(change["table"]), id);
        return {
          id,
          event: change["event"] ?? "*",
          schema: change["schema"] ?? "public",
          table: String(change["table"] ?? ""),
          filter: change["filter"] ?? "",
        };
      });
      this.joinedTopics.push(topic);
      const waiters = this.joinWaiters;
      this.joinWaiters = [];
      for (const wake of waiters) wake();
      this.sendWs(client, {
        topic,
        event: "phx_reply",
        payload: { status: "ok", response: { postgres_changes: subs } },
        ref,
        join_ref: msg["join_ref"],
      });
      return;
    }
    if (event === "heartbeat") {
      this.sendWs(client, {
        topic: "phoenix",
        event: "phx_reply",
        payload: { status: "ok", response: {} },
        ref,
      });
      return;
    }
    if (event === "phx_leave") {
      client.socket.end();
    }
  }

  private emitChange(type: string, table: string, row: Row): void {
    for (const client of this.clients) {
      if (client.topic === null) continue;
      const subId = client.subs.get(table);
      if (subId === undefined) continue;
      this.sendWs(client, {
        topic: client.topic,
        event: "postgres_changes",
        payload: {
          data: {
            type,
            schema: "public",
            table,
            record: { ...row },
            columns: [
              { name: "id", type: "int8" },
              { name: "workspace_id", type: "text" },
            ],
            errors: null,
            commit_timestamp: this.nowIso(),
          },
          ids: [subId],
        },
      });
    }
  }
}
