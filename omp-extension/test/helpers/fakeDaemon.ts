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
    order: string[];
    authHeaders: (string | undefined)[];
  };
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
    order: [],
    authHeaders: [],
  };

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
          listen_addr: `127.0.0.1:${(server.address() as AddressInfo).port}`,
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
        const b = body as { session_id: string; role: string };
        send(200, {
          id: 7,
          workspace_id: workspaceId,
          agent_id: b.session_id,
          role: b.role,
          session_id: b.session_id,
          status: "online",
        });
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
    close: () =>
      (() => {
        const closed = Promise.withResolvers<void>();
        server.close(() => closed.resolve());
        return closed.promise;
      })(),
  };
}
