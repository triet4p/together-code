// Contract-faithful localhost daemon double for unit tests.
//
// Implements the exact loopback surface the bridge uses: bearer auth on
// every route, GET /health, POST /agents/register, POST /sessions/register,
// plus the daemon-owned state files (workspace-id, token, endpoint.json)
// in a temp workspace. Records calls so tests can assert ordering and
// payloads (never tokens).
import { createServer, type Server } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AddressInfo } from "node:net";

export const FAKE_TOKEN = "fake-loopback-token-for-tests";
export const FAKE_WS = "11111111-2222-3333-4444-555555555555";

export interface FakeDaemonOptions {
  workspaceId?: string;
  pid?: number;
  startedAt?: string;
  failAgentRegister?: boolean;
  /** Delay before answering POST /messages/poll (keeps poll loops calm). */
  pollDelayMs?: number;
  /** Answer POST /agents/heartbeat with 502 (upstream write failure). */
  failHeartbeat?: boolean;
  /** Answer POST /agents/shutdown with 502 (upstream write failure). */
  failShutdown?: boolean;
  /** Answer POST /sessions/unregister with 502. */
  failUnregister?: boolean;
  /** Delay answering POST /agents/shutdown (simulates a wedged daemon write). */
  shutdownDelayMs?: number;
  /** Delay answering POST /agents/register (simulates a slow cold-daemon write). */
  agentRegisterDelayMs?: number;
}

export interface FakeDaemon {
  baseUrl: string;
  workspaceId: string;
  close: () => Promise<void>;
  calls: {
    health: number;
    agentRegister: number;
    sessionRegister: number;
    agentBodies: unknown[];
    sessionBodies: unknown[];
    pollBodies: Record<string, unknown>[];
    ackBodies: Record<string, unknown>[];
    heartbeatBodies: Record<string, unknown>[];
    shutdownBodies: Record<string, unknown>[];
    unregisterBodies: Record<string, unknown>[];
    order: string[];
    authHeaders: (string | undefined)[];
    /** Task ids requested via GET /tasks/:id, in order. */
    taskGetIds: number[];
    /** Task ids patched via PATCH /tasks/:id, in order. */
    taskPatchIds: number[];
    /** Bodies received via PATCH /tasks/:id, in order. */
    taskPatchBodies: Record<string, unknown>[];
  };
  /** Queue one poll batch (envelopes as plain {seq,event_id,kind,payload}). */
  enqueuePollBatch: (envelopes: unknown[]) => void;
}

export async function startFakeDaemon(
  workspaceDir: string,
  opts: FakeDaemonOptions = {},
): Promise<FakeDaemon> {
  const workspaceId = opts.workspaceId ?? FAKE_WS;
  const pid = opts.pid ?? 4242;
  const startedAt = opts.startedAt ?? "2026-01-01T00:00:00Z";
  const calls: FakeDaemon["calls"] = {
    health: 0,
    agentRegister: 0,
    sessionRegister: 0,
    agentBodies: [],
    sessionBodies: [],
    pollBodies: [],
    ackBodies: [],
    heartbeatBodies: [],
    shutdownBodies: [],
    unregisterBodies: [],
    order: [],
    authHeaders: [],
    taskGetIds: [],
    taskPatchIds: [],
    taskPatchBodies: [],
  };
  const pollBatches: unknown[][] = [];

  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    calls.authHeaders.push(req.headers.authorization);
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
      send(401, { error: "unauthorized" });
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body: unknown = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/health") {
        calls.health++;
        send(200, {
          ok: true,
          pid,
          workspace_id: workspaceId,
          status: "ok",
          started_at: startedAt,
          listen_addr: `127.0.0.1:${(server.address() as AddressInfo | null)?.port ?? 0}`,
        });
        return;
      }
      if (req.method === "POST" && url === "/agents/register") {
        calls.agentRegister++;
        calls.order.push("agents/register");
        calls.agentBodies.push(body);
        if (opts.failAgentRegister === true) {
          send(502, { error: "upstream request failed" });
          return;
        }
        const respond = (): void => {
          if (res.destroyed) return;
          const b = body as { session_id: string; role: string };
          send(200, {
            id: 7,
            workspace_id: workspaceId,
            agent_id: b.session_id,
            role: b.role,
            session_id: b.session_id,
            status: "online",
          });
        };
        if ((opts.agentRegisterDelayMs ?? 0) > 0) {
          setTimeout(respond, opts.agentRegisterDelayMs);
        } else {
          respond();
        }
        return;
      }
      if (req.method === "POST" && url === "/sessions/register") {
        calls.sessionRegister++;
        calls.order.push("sessions/register");
        calls.sessionBodies.push(body);
        const b = body as { session_id: string; role: string };
        send(200, { session_id: b.session_id, role: b.role, registered: true });
        return;
      }
      if (req.method === "POST" && url === "/agents/heartbeat") {
        calls.order.push("agents/heartbeat");
        calls.heartbeatBodies.push(body as Record<string, unknown>);
        if (opts.failHeartbeat === true) {
          send(502, { error: "upstream request failed" });
          return;
        }
        const b = body as { session_id: string; agent_id?: string };
        send(200, {
          id: 7,
          workspace_id: workspaceId,
          agent_id: b.agent_id ?? b.session_id,
          session_id: b.session_id,
          status: "online",
        });
        return;
      }
      if (req.method === "POST" && url === "/agents/shutdown") {
        calls.order.push("agents/shutdown");
        calls.shutdownBodies.push(body as Record<string, unknown>);
        if (opts.failShutdown === true) {
          send(502, { error: "upstream request failed" });
          return;
        }
        const b = body as { session_id: string; agent_id?: string; status?: string };
        const respond = (): void => {
          if (res.destroyed) return;
          send(200, {
            id: 7,
            workspace_id: workspaceId,
            agent_id: b.agent_id ?? b.session_id,
            session_id: b.session_id,
            status: b.status ?? "attention_needed",
          });
        };
        if ((opts.shutdownDelayMs ?? 0) > 0) {
          setTimeout(respond, opts.shutdownDelayMs);
        } else {
          respond();
        }
        return;
      }
      if (req.method === "POST" && url === "/sessions/unregister") {
        calls.order.push("sessions/unregister");
        calls.unregisterBodies.push(body as Record<string, unknown>);
        if (opts.failUnregister === true) {
          send(502, { error: "upstream request failed" });
          return;
        }
        const b = body as { session_id: string };
        send(200, { session_id: b.session_id, registered: false });
        return;
      }
      if (req.method === "POST" && url === "/messages/poll") {
        calls.pollBodies.push(body as Record<string, unknown>);
        const batch = pollBatches.shift() ?? [];
        const respond = (): void =>
          send(200, { messages: batch, timed_out: batch.length === 0 });
        if ((opts.pollDelayMs ?? 0) > 0) {
          setTimeout(respond, opts.pollDelayMs);
        } else {
          respond();
        }
        return;
      }
      if (req.method === "POST" && url === "/messages/ack") {
        calls.ackBodies.push(body as Record<string, unknown>);
        const b = body as { event_id: string };
        send(200, { event_id: b.event_id, seq: 0, state: "acked" });
        return;
      }
      if (req.method === "GET" && url === "/tasks") {
        send(200, { tasks: [] });
        return;
      }
      const taskMatch = /^\/tasks\/(\d+)$/.exec(url);
      if (taskMatch !== null && (req.method === "GET" || req.method === "PATCH")) {
        const id = Number(taskMatch[1]);
        const row: Record<string, unknown> = {
          id,
          workspace_id: workspaceId,
          plan_id: 5,
          title: `task-${id}`,
          state: "in_progress",
          assignee_agent_id: null,
          blocked_reason: null,
          blocked_next_action: null,
          evidence_link: null,
          evidence_ref_id: null,
          evidence_digest: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        };
        if (req.method === "GET") {
          calls.taskGetIds.push(id);
        } else {
          calls.taskPatchIds.push(id);
          const patchBody =
            body !== null && typeof body === "object" && !Array.isArray(body)
              ? (body as Record<string, unknown>)
              : {};
          calls.taskPatchBodies.push(patchBody);
          if (typeof patchBody["state"] === "string") {
            row["state"] = patchBody["state"];
          }
        }
        send(200, row);
        return;
      }
      send(404, { error: "not found" });
    });
  });

  const listen = Promise.withResolvers<void>();
  server.once("error", listen.reject);
  server.listen(0, "127.0.0.1", listen.resolve);
  await listen.promise;
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const stateDir = path.join(workspaceDir, ".tmp", "daemon");
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "workspace-id"), `${workspaceId}\n`, "utf8");
  await writeFile(path.join(stateDir, "token"), `${FAKE_TOKEN}\n`, "utf8");
  await writeFile(
    path.join(stateDir, "endpoint.json"),
    JSON.stringify({
      listen_addr: `127.0.0.1:${port}`,
      base_url: baseUrl,
      token_file: path.join(stateDir, "token"),
      workspace_id: workspaceId,
    }),
    "utf8",
  );

  return {
    baseUrl,
    workspaceId,
    calls,
    enqueuePollBatch: (envelopes: unknown[]) => {
      pollBatches.push(envelopes);
    },
    close: () =>
      (() => {
        const closed = Promise.withResolvers<void>();
        server.close(() => closed.resolve());
        return closed.promise;
      })(),
  };
}
