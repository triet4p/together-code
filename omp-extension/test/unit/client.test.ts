import { describe, expect, it } from "vitest";
import {
  DaemonClient,
  DaemonHttpError,
  WorkspaceMismatchError,
  validateHealth,
} from "../../src/daemon/client.js";

const WS = "11111111-2222-3333-4444-555555555555";

describe("DaemonClient auth", () => {
  it("sends the bearer token header on requests", async () => {
    let seenAuth: string | undefined;
    let seenUrl: string | undefined;
    const fetchImpl = async (input: string, init?: RequestInit) => {
      seenUrl = input;
      seenAuth = (init?.headers as Record<string, string>)["Authorization"];
      return new Response(
        JSON.stringify({
          ok: true,
          pid: 99,
          workspace_id: WS,
          status: "ok",
          started_at: "2026-01-01T00:00:00Z",
          listen_addr: "127.0.0.1:18765",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const client = new DaemonClient("http://127.0.0.1:18765", "fake-token-xyz", { fetchImpl });
    const health = await client.health();
    expect(seenAuth).toBe("Bearer fake-token-xyz");
    expect(seenUrl).toBe("http://127.0.0.1:18765/health");
    expect(health.workspace_id).toBe(WS);
  });

  it("maps 401 to DaemonHttpError without leaking the token", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    const client = new DaemonClient("http://127.0.0.1:18765", "fake-token-xyz", { fetchImpl });
    const err = await client.health().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect((err as DaemonHttpError).status).toBe(401);
    expect((err as Error).message).not.toContain("fake-token-xyz");
  });

  it("posts agent registration with session id, role, and workspace", async () => {
    let body: unknown;
    const fetchImpl = async (_input: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ id: 1, workspace_id: WS, agent_id: "s1", role: "main", session_id: "s1", status: "online" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const client = new DaemonClient("http://127.0.0.1:18765", "t", { fetchImpl });
    const row = await client.registerAgent({ sessionId: "s1", role: "main", workspaceId: WS });
    expect(body).toEqual({ session_id: "s1", role: "main", workspace_id: WS });
    expect(row.status).toBe("online");
  });
});

describe("DaemonClient session lifecycle wire", () => {
  it("posts heartbeat/shutdown/unregister with session identity and explicit status", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({ session_id: "s1", agent_id: "s1", status: "online", registered: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const client = new DaemonClient("http://127.0.0.1:18765", "t", { fetchImpl });
    await client.heartbeatAgent({ sessionId: "s1", agentId: "s1" });
    await client.shutdownAgent({ sessionId: "s1", agentId: "s1", status: "offline" });
    await client.unregisterSession({ sessionId: "s1" });
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:18765/agents/heartbeat",
        body: { session_id: "s1", agent_id: "s1" },
      },
      {
        url: "http://127.0.0.1:18765/agents/shutdown",
        body: { session_id: "s1", status: "offline", agent_id: "s1" },
      },
      {
        url: "http://127.0.0.1:18765/sessions/unregister",
        body: { session_id: "s1" },
      },
    ]);
  });

  it("omits agent_id when not supplied (daemon defaults it to session_id)", async () => {
    let body: unknown;
    const fetchImpl = async (_input: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ session_id: "s2", status: "online" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const client = new DaemonClient("http://127.0.0.1:18765", "t", { fetchImpl });
    await client.heartbeatAgent({ sessionId: "s2" });
    expect(body).toEqual({ session_id: "s2" });
  });
});

describe("DaemonClient task proxy wire", () => {
  it("PATCHes task updates with only the supplied body fields", async () => {
    let seenMethod: string | undefined;
    let seenUrl: string | undefined;
    let seenBody: unknown;
    const fetchImpl = async (input: string, init?: RequestInit) => {
      seenUrl = input;
      seenMethod = init?.method;
      seenBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ id: 3, workspace_id: WS, plan_id: null, title: "t", state: "done" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const client = new DaemonClient("http://127.0.0.1:18765", "t", { fetchImpl });
    const row = await client.updateTask(3, { state: "done", evidence_ref_id: "ev-1" });
    expect(seenMethod).toBe("PATCH");
    expect(seenUrl).toBe("http://127.0.0.1:18765/tasks/3");
    expect(seenBody).toEqual({ state: "done", evidence_ref_id: "ev-1" });
    expect(row.state).toBe("done");
  });

  it("builds list query strings and dependency routes", async () => {
    const urls: string[] = [];
    const fetchImpl = async (input: string, _init?: RequestInit) => {
      urls.push(input);
      return new Response(JSON.stringify({ tasks: [], dependencies: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const client = new DaemonClient("http://127.0.0.1:18765", "t", { fetchImpl });
    await client.listTasks({ state: "ready", assigneeAgentId: "a1", planId: 7, limit: 10 });
    await client.listDependencies(3);
    await client.listInbox({ status: "pending" });
    expect(urls).toEqual([
      "http://127.0.0.1:18765/tasks?state=ready&assignee_agent_id=a1&plan_id=7&limit=10",
      "http://127.0.0.1:18765/tasks/3/dependencies",
      "http://127.0.0.1:18765/inbox?status=pending",
    ]);
  });
});

describe("validateHealth", () => {
  it("adopts only the correct workspace", () => {
    const ok = validateHealth({ ok: true, workspace_id: WS, pid: 5, started_at: "t" }, WS);
    expect(ok.workspaceId).toBe(WS);
    expect(() =>
      validateHealth({ ok: true, workspace_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }, WS),
    ).toThrow(WorkspaceMismatchError);
    expect(() => validateHealth({ ok: false, workspace_id: WS }, WS)).toThrow(/ok=true/);
  });
});
