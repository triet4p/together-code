import { describe, expect, it } from "vitest";
import { overviewView } from "./views";
import {
  emptyCompose,
  liveRealtime,
  loadedStore,
  overviewHandlers,
  overviewModel,
} from "./inbox-test-helpers";

describe("live-connection submit gate", () => {
  it("refuses the send without minting a key or RPC while not live, keeping the draft", async () => {
    const { client, store, mintedKeys } = await loadedStore([], () => false);
    expect(await store.send("hello agent")).toBe("not-actionable");
    expect(client.rpcCalls).toHaveLength(0);
    expect(mintedKeys).toEqual([]);
    const compose = store.getSnapshot().compose;
    expect(compose.draft).toBe("hello agent");
    expect(compose.dedupKey).toBeNull();
    expect(compose.error).toContain("not sent");
  });

  it("refuses an uncertain retry while not live and keeps the locked action intact", async () => {
    let allowed = true;
    const { client, store, mintedKeys } = await loadedStore([], () => allowed);
    client.rpcImpl = async () => ({ data: null, error: { message: "network down" } });
    expect(await store.send("locked text")).toBe("uncertain");
    const rpcBefore = client.rpcCalls.length;
    allowed = false;
    expect(await store.retrySend()).toBe("not-actionable");
    expect(client.rpcCalls).toHaveLength(rpcBefore);
    expect(mintedKeys).toEqual(["key-1"]);
    const compose = store.getSnapshot().compose;
    expect(compose.status).toBe("uncertain");
    expect(compose.lockedMessage).toBe("locked text");
    expect(compose.dedupKey).toBe("key-1");
    expect(compose.error).toContain("not sent");
    // Reconnecting re-enables the manual retry only: nothing fired on its own.
    allowed = true;
    client.rpcImpl = null;
    expect(await store.retrySend()).toBe("queued");
    expect(client.rpcCalls[client.rpcCalls.length - 1]?.args["p_dedup_key"]).toBe("key-1");
  });

  it("disables Send with a reason while offline, and Retry while uncertain", async () => {
    const blocked = {
      ...liveRealtime(),
      channelState: "live" as const,
      status: "offline" as const,
      linkOnline: false,
      canSubmit: false,
    };
    const view = overviewView(
      overviewModel({ realtime: blocked }),
      overviewHandlers(),
    );
    document.body.append(view);
    const send = view.querySelector<HTMLButtonElement>(".inbox-submit")!;
    expect(send.disabled).toBe(true);
    expect(view.querySelector(".inbox-blocked")?.textContent).toContain("offline");
    const textarea = view.querySelector<HTMLTextAreaElement>("textarea#inbox-message")!;
    expect(textarea.disabled).toBe(false);
    document.body.replaceChildren();

    const uncertainView = overviewView(
      overviewModel({
        realtime: blocked,
        inboxCompose: emptyCompose({
          draft: "locked text",
          lockedMessage: "locked text",
          dedupKey: "key-1",
          status: "uncertain",
          error: "Your message could not be confirmed. Please try again.",
        }),
      }),
      overviewHandlers(),
    );
    document.body.append(uncertainView);
    const retry = uncertainView.querySelector<HTMLButtonElement>(".inbox-retry")!;
    expect(retry.disabled).toBe(true);
    document.body.replaceChildren();
  });
});
