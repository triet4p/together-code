import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DiscoveryError,
  isWorkspaceId,
  loadDiscovery,
  validateEndpoint,
} from "../../src/daemon/discovery.js";

const WS = "11111111-2222-3333-4444-555555555555";
const WS2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function goodEndpoint(wsDir: string, overrides: Record<string, unknown> = {}) {
  return {
    listen_addr: "127.0.0.1:18765",
    base_url: "http://127.0.0.1:18765",
    token_file: path.join(wsDir, ".tmp", "daemon", "token"),
    workspace_id: WS,
    ...overrides,
  };
}

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "tc-ext-discovery-"));
  await mkdir(path.join(dir, ".tmp", "daemon"), { recursive: true });
  return dir;
}

describe("validateEndpoint", () => {
  it("accepts a well-formed loopback endpoint", async () => {
    const wsDir = await tempWorkspace();
    const ep = validateEndpoint(goodEndpoint(wsDir), wsDir);
    expect(ep.port).toBe(18765);
    expect(ep.workspaceId).toBe(WS);
    expect(ep.baseUrl).toBe("http://127.0.0.1:18765");
  });

  it("rejects a non-loopback base_url host before any bearer could be sent", async () => {
    const wsDir = await tempWorkspace();
    expect(() =>
      validateEndpoint(goodEndpoint(wsDir, { base_url: "http://192.168.1.5:18765" }), wsDir),
    ).toThrow(/not loopback/);
  });

  it("rejects a non-loopback listen_addr and a port mismatch", async () => {
    const wsDir = await tempWorkspace();
    expect(() =>
      validateEndpoint(goodEndpoint(wsDir, { listen_addr: "0.0.0.0:18765" }), wsDir),
    ).toThrow(/not loopback/);
    expect(() =>
      validateEndpoint(goodEndpoint(wsDir, { base_url: "http://127.0.0.1:9999" }), wsDir),
    ).toThrow(/does not match/);
  });

  it("rejects credentials in base_url and a token_file escaping the workspace", async () => {
    const wsDir = await tempWorkspace();
    expect(() =>
      validateEndpoint(goodEndpoint(wsDir, { base_url: "http://u:p@127.0.0.1:18765" }), wsDir),
    ).toThrow(/credentials/);
    expect(() =>
      validateEndpoint(goodEndpoint(wsDir, { token_file: "C:\\outside\\token" }), wsDir),
    ).toThrow(/escapes the workspace/);
  });

  it("rejects malformed workspace ids", async () => {
    const wsDir = await tempWorkspace();
    expect(() => validateEndpoint(goodEndpoint(wsDir, { workspace_id: "nope" }), wsDir)).toThrow(
      /not a valid workspace id/,
    );
    expect(isWorkspaceId(WS)).toBe(true);
    expect(isWorkspaceId("11111111_2222_3333_4444_555555555555")).toBe(false);
  });
});

describe("loadDiscovery", () => {
  it("returns null endpoint for a fresh workspace (spawn-worthy)", async () => {
    const wsDir = await tempWorkspace();
    const d = await loadDiscovery(wsDir);
    expect(d.endpoint).toBeNull();
    expect(d.identityWorkspaceId).toBeNull();
  });

  it("rejects a corrupt identity file loudly instead of re-minting", async () => {
    const wsDir = await tempWorkspace();
    await writeFile(path.join(wsDir, ".tmp", "daemon", "workspace-id"), "garbage\n", "utf8");
    await expect(loadDiscovery(wsDir)).rejects.toMatchObject({
      name: "DiscoveryError",
      kind: "corrupt-identity",
    } satisfies Partial<DiscoveryError>);
  });

  it("rejects identity/endpoint workspace mismatch", async () => {
    const wsDir = await tempWorkspace();
    await writeFile(path.join(wsDir, ".tmp", "daemon", "workspace-id"), `${WS}\n`, "utf8");
    await writeFile(
      path.join(wsDir, ".tmp", "daemon", "endpoint.json"),
      JSON.stringify(goodEndpoint(wsDir, { workspace_id: WS2 })),
      "utf8",
    );
    await expect(loadDiscovery(wsDir)).rejects.toThrow(/workspace mismatch/);
  });

  it("rejects non-JSON endpoint.json", async () => {
    const wsDir = await tempWorkspace();
    await writeFile(path.join(wsDir, ".tmp", "daemon", "endpoint.json"), "not json", "utf8");
    await expect(loadDiscovery(wsDir)).rejects.toThrow(/not valid JSON/);
  });
});
