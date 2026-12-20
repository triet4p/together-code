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
