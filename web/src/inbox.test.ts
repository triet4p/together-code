import { describe, expect, it } from "vitest";
import {
  fetchInboxByKey,
  fetchRecentInbox,
  inboxStatusLabel,
  validateMessage,
  type RpcResultLike,
} from "./inbox";
import { overviewView } from "./views";
import {
  deferred,
  emptyCompose,
  FakeInboxClient,
  type FakeRow,
  flush,
  inboxRow,
  loadedStore,
  NOW,
  overviewHandlers,
  overviewModel,
  WS_A,
  WS_B,
} from "./inbox-test-helpers";

describe("validateMessage", () => {
  it("mirrors the server trimmed 1..4000 rule", () => {
    expect(validateMessage("   ")).toEqual({ trimmed: "", error: expect.any(String) });
    expect(validateMessage("  hi  ")).toEqual({ trimmed: "hi", error: null });
    expect(validateMessage("x".repeat(4000)).error).toBeNull();
    expect(validateMessage(` ${"x".repeat(4001)} `).error).toContain("4000");
  });

  it("labels pending as Queued and passes delivered/acked/other near-verbatim", () => {
    expect(inboxStatusLabel("pending")).toBe("Queued");
    expect(inboxStatusLabel("delivered")).toBe("delivered");
    expect(inboxStatusLabel("acked")).toBe("acked");
    expect(inboxStatusLabel("something_else")).toBe("something_else");
  });
});

describe("inbox fetch mapping", () => {
  it("scopes the sent list by workspace, newest first, capped at 20, and maps schema fields", async () => {
    const client = new FakeInboxClient();
    const rows: FakeRow[] = [];
    for (let i = 1; i <= 24; i += 1) {
      rows.push({
        ...inboxRow({
          id: i,
          message: `msg ${i}`,
          dedupKey: `k-${i}`,
          status: i === 24 ? "acked" : i === 23 ? "delivered" : "pending",
          createdAt: new Date(NOW + i * 1000).toISOString(),
          updatedAt: new Date(NOW + i * 1000).toISOString(),
        }),
        workspaceId: WS_A,
      });
    }
    rows.push({ ...inboxRow({ id: 900, message: "foreign newest" }), workspaceId: WS_B });
    client.rows = rows;
    const { rows: fetched, error } = await fetchRecentInbox(client, WS_A);
    expect(error).toBeNull();
    expect(fetched).toHaveLength(20);
    expect(fetched[0]).toMatchObject({ id: 24, message: "msg 24", status: "acked", dedupKey: "k-24" });
    expect(fetched[1]).toMatchObject({ id: 23, status: "delivered" });
    expect(fetched.some((r) => r.message === "foreign newest")).toBe(false);
  });

  it("reads back exactly the row owning a dedup key in one workspace", async () => {
    const client = new FakeInboxClient();
    client.rows = [
      { ...inboxRow({ id: 5, message: "mine", dedupKey: "key-1" }), workspaceId: WS_A },
      { ...inboxRow({ id: 6, message: "same key elsewhere", dedupKey: "key-1" }), workspaceId: WS_B },
    ];
    const { row, error } = await fetchInboxByKey(client, WS_A, "key-1");
    expect(error).toBeNull();
    expect(row).toMatchObject({ id: 5, message: "mine" });
    const missing = await fetchInboxByKey(client, WS_A, "nope");
    expect(missing.row).toBeNull();
  });
});

describe("inbox store send paths", () => {
  it("rejects blank and oversize messages client-side: no RPC, no key minted, draft kept", async () => {
    const { client, store, mintedKeys } = await loadedStore();
    expect(await store.send("   ")).toBe("validation-error");
    expect(store.getSnapshot().compose.draft).toBe("   ");
    expect(store.getSnapshot().compose.error).toContain("Enter a message");
    expect(await store.send("x".repeat(4001))).toBe("validation-error");
    expect(store.getSnapshot().compose.error).toContain("4000");
    expect(client.rpcCalls).toHaveLength(0);
    expect(mintedKeys).toEqual([]);
  });

  it("enqueues once via the RPC with an explicit null target and confirms queued from readback", async () => {
    const { client, store } = await loadedStore();
    expect(await store.send("  hello agent  ")).toBe("queued");
    expect(client.rpcCalls).toEqual([
      {
        fn: "owner_enqueue_inbox",
        args: {
          p_workspace_id: WS_A,
          p_message: "hello agent",
          p_dedup_key: "key-1",
          p_target_agent_id: null,
        },
      },
    ]);
    const args = client.rpcCalls[0]!.args;
    expect(args).not.toHaveProperty("p_target_session_id");
    expect(args).not.toHaveProperty("target_agent_id");
    const compose = store.getSnapshot().compose;
    expect(compose.status).toBe("queued");
    expect(compose.dedupKey).toBe("key-1");
    expect(compose.confirmed).toMatchObject({ message: "hello agent", status: "pending", targetAgentId: null, targetSessionId: null });
    expect(inboxStatusLabel(compose.confirmed!.status)).toBe("Queued");
    await flush();
    expect(store.getSnapshot().sent.map((r) => r.message)).toEqual(["hello agent"]);
    expect(client.rows).toHaveLength(1);
  });

  it("is single-flight: a concurrent second send never reaches the RPC", async () => {
    const { client, store } = await loadedStore();
    const gate = deferred<RpcResultLike>();
    client.rpcImpl = () => gate.promise;
    const first = store.send("in flight");
    expect(await store.send("in flight")).toBe("already-sending");
    expect(client.rpcCalls).toHaveLength(1);
    expect(store.getSnapshot().compose.status).toBe("sending");
    gate.resolve(client.applyEnqueue(client.rpcCalls[0]!.args));
    expect(await first).toBe("queued");
    expect(client.rpcCalls).toHaveLength(1);
  });

  it("reconciles an ambiguous throw after commit by readback to queued with the same key", async () => {
    const { client, store, mintedKeys } = await loadedStore();
    client.rpcImpl = async (args) => {
      client.applyEnqueue(args);
      throw new Error("network lost after commit");
    };
    expect(await store.send("landed anyway")).toBe("queued");
    expect(mintedKeys).toEqual(["key-1"]);
    expect(client.rpcCalls).toHaveLength(1);
    expect(store.getSnapshot().compose.confirmed?.message).toBe("landed anyway");
  });

  it("keeps an unconfirmed send uncertain and retries with the identical key and message", async () => {
    const { client, store, mintedKeys } = await loadedStore();
    client.rpcImpl = async () => ({
      data: null,
      error: { message: "operation not permitted for this workspace" },
    });
    expect(await store.send("try again later")).toBe("uncertain");
    const uncertain = store.getSnapshot().compose;
    expect(uncertain.status).toBe("uncertain");
    expect(uncertain.draft).toBe("try again later");
    expect(uncertain.lockedMessage).toBe("try again later");
    expect(uncertain.dedupKey).toBe("key-1");
    expect(uncertain.error).toContain("could not be confirmed");
    expect(client.rows).toHaveLength(0);

    client.rpcImpl = null;
    expect(await store.retrySend()).toBe("queued");
    expect(mintedKeys).toEqual(["key-1"]);
    expect(client.rpcCalls).toHaveLength(2);
    expect(client.rpcCalls[1]).toEqual(client.rpcCalls[0]);
    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]).toMatchObject({ message: "try again later", dedupKey: "key-1" });
  });

  it("treats a send while uncertain as a retry of the locked action, never a new key", async () => {
    const { client, store, mintedKeys } = await loadedStore();
    client.rpcImpl = async () => ({ data: null, error: { message: "boom" } });
    expect(await store.send("locked text")).toBe("uncertain");
    client.rpcImpl = null;
    expect(await store.send("edited text")).toBe("queued");
    expect(mintedKeys).toEqual(["key-1"]);
    expect(client.rpcCalls[1]!.args["p_message"]).toBe("locked text");
    expect(client.rows[0]?.message).toBe("locked text");
  });

  it("reports a conflict when the key already owns a different message, without overwriting or re-sending", async () => {
    const existing: FakeRow = {
      ...inboxRow({ id: 42, message: "stored first", dedupKey: "key-1" }),
      workspaceId: WS_A,
    };
    const { client, store } = await loadedStore([existing]);
    expect(await store.send("different text")).toBe("conflict");
    const compose = store.getSnapshot().compose;
    expect(compose.status).toBe("conflict");
    expect(compose.conflict).toMatchObject({ id: 42, message: "stored first" });
    expect(compose.draft).toBe("different text");
    expect(compose.lockedMessage).toBe("different text");
    expect(compose.dedupKey).toBe("key-1");
    expect(client.rpcCalls).toHaveLength(1);
    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]?.message).toBe("stored first");
    // The conflicted action stays closed until explicitly abandoned.
    expect(await store.send("different text")).toBe("not-actionable");
    expect(client.rpcCalls).toHaveLength(1);
    store.newMessage();
    expect(store.getSnapshot().compose).toEqual(emptyCompose());
  });

  it("detects a conflict through the ambiguous-failure readback too", async () => {
    const existing: FakeRow = {
      ...inboxRow({ id: 43, message: "winner text", dedupKey: "key-1" }),
      workspaceId: WS_A,
    };
    const { client, store } = await loadedStore([existing]);
    client.rpcImpl = async () => {
      throw new Error("response lost");
    };
    expect(await store.send("loser text")).toBe("conflict");
    expect(store.getSnapshot().compose.conflict?.message).toBe("winner text");
    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]?.message).toBe("winner text");
  });

  it("mints a new key for an intentional resend of the same text after queued, landing a second row", async () => {
    const { client, store, mintedKeys } = await loadedStore();
    expect(await store.send("hello again")).toBe("queued");
    expect(await store.send("hello again")).toBe("queued");
    expect(mintedKeys).toEqual(["key-1", "key-2"]);
    expect(client.rpcCalls).toHaveLength(2);
    for (const call of client.rpcCalls) {
      expect(call.fn).toBe("owner_enqueue_inbox");
      expect(call.args["p_target_agent_id"]).toBeNull();
      expect(call.args).not.toHaveProperty("p_target_session_id");
      expect(Object.keys(call.args).sort()).toEqual([
        "p_dedup_key",
        "p_message",
        "p_target_agent_id",
        "p_workspace_id",
      ]);
    }
    expect(client.rpcCalls[0]!.args["p_dedup_key"]).not.toBe(
      client.rpcCalls[1]!.args["p_dedup_key"],
    );
    expect(client.rows.map((r) => [r.message, r.dedupKey])).toEqual([
      ["hello again", "key-1"],
      ["hello again", "key-2"],
    ]);
    await flush();
    expect(store.getSnapshot().sent).toHaveLength(2);
  });

  it("also mints a new key after an explicit New message reset", async () => {
    const { client, store, mintedKeys } = await loadedStore();
    expect(await store.send("first")).toBe("queued");
    store.newMessage();
    expect(store.getSnapshot().compose).toEqual(emptyCompose());
    expect(await store.send("first")).toBe("queued");
    expect(mintedKeys).toEqual(["key-1", "key-2"]);
    expect(client.rows).toHaveLength(2);
  });

  it("drops a late result after a workspace switch; returning shows the landed row honestly and can retry the same key", async () => {
    const { client, store, mintedKeys } = await loadedStore();
    const gate = deferred<RpcResultLike>();
    client.rpcImpl = () => gate.promise;
    const pending = store.send("sent from alpha");
    store.syncSelection(WS_B);
    await flush();
    gate.resolve(client.applyEnqueue(client.rpcCalls[0]!.args));
    expect(await pending).toBe("dropped");
    const beta = store.getSnapshot();
    expect(beta.workspaceId).toBe(WS_B);
    expect(beta.sent).toEqual([]);
    expect(beta.compose.status).toBe("idle");

    client.rpcImpl = null;
    store.syncSelection(WS_A);
    await flush();
    const alpha = store.getSnapshot();
    // The landed row is visible in the sent list; the abandoned action
    // fell back to uncertain with its key retained (no new mint).
    expect(alpha.sent.map((r) => r.message)).toEqual(["sent from alpha"]);
    expect(alpha.compose.status).toBe("uncertain");
    expect(alpha.compose.dedupKey).toBe("key-1");
    expect(await store.retrySend()).toBe("queued");
    expect(mintedKeys).toEqual(["key-1"]);
    expect(client.rpcCalls[1]!.args["p_dedup_key"]).toBe("key-1");
    expect(client.rows).toHaveLength(1);
  });

  it("clears the stale Sending state immediately when a mid-flight switch goes away and back before the late result lands", async () => {
    const { client, store } = await loadedStore();
    const gate = deferred<RpcResultLike>();
    client.rpcImpl = () => gate.promise;
    const pending = store.send("round trip mid-flight");
    expect(store.getSnapshot().compose.status).toBe("sending");
    store.syncSelection(WS_B);
    await flush();
    store.syncSelection(WS_A);
    await flush();
    // Still in flight from the app's point of view: Sending shown.
    expect(store.getSnapshot().compose.status).toBe("sending");

    const seen: string[] = [];
    const unsubscribe = store.subscribe((snapshot) => {
      seen.push(snapshot.compose.status);
    });
    gate.resolve(client.applyEnqueue(client.rpcCalls[0]!.args));
    expect(await pending).toBe("dropped");
    unsubscribe();
    // The abandon repainted synchronously on the late result: the
    // current snapshot is already out of `sending` (no tick wait) and
    // a subscriber saw the uncertain state, while the dropped result
    // itself was never applied as queued.
    expect(store.getSnapshot().compose.status).toBe("uncertain");
    expect(store.getSnapshot().compose.error).toContain("could not be confirmed");
    expect(store.getSnapshot().compose.dedupKey).toBe("key-1");
    expect(seen).toContain("uncertain");
    expect(seen).not.toContain("queued");
    // The landed row is still visible honestly via the sent list.
    await flush();
    expect(store.getSnapshot().sent.map((r) => r.message)).toContain("round trip mid-flight");
  });

  it("drops a late result after sign-out and forgets drafts and keys", async () => {
    const { client, store, manager } = await loadedStore();
    const gate = deferred<RpcResultLike>();
    client.rpcImpl = () => gate.promise;
    const pending = store.send("before sign out");
    await manager.signOut();
    // The main shell invalidates the inbox store on sign-out.
    store.invalidate();
    gate.resolve(client.applyEnqueue(client.rpcCalls[0]!.args));
    expect(await pending).toBe("dropped");
    const snapshot = store.getSnapshot();
    expect(snapshot.workspaceId).toBeNull();
    expect(snapshot.sent).toEqual([]);
    expect(snapshot.compose).toEqual(emptyCompose());
    // The server row may have landed; the dropped UI must not show it.
    expect(client.rows).toHaveLength(1);
  });

  it("retains a workspace draft (in memory, no key minted) across a switch away and back", async () => {
    const { store, mintedKeys } = await loadedStore();
    store.updateDraft("draft for alpha");
    store.syncSelection(WS_B);
    await flush();
    expect(store.getSnapshot().compose.draft).toBe("");
    store.syncSelection(WS_A);
    await flush();
    expect(store.getSnapshot().compose.draft).toBe("draft for alpha");
    expect(store.getSnapshot().compose.dedupKey).toBeNull();
    expect(mintedKeys).toEqual([]);
  });
});

describe("inbox section rendering", () => {
  it("renders a labelled compose form with character count and the queue honesty copy", () => {
    const view = overviewView(overviewModel(), overviewHandlers());
    document.body.append(view);
    const textarea = view.querySelector<HTMLTextAreaElement>("textarea#inbox-message")!;
    const label = view.querySelector<HTMLLabelElement>("label[for='inbox-message']")!;
    expect(textarea).not.toBeNull();
    expect(label.textContent).toContain("Message");
    expect(label.htmlFor).toBe(textarea.id);
    expect(view.querySelector(".inbox-count")?.textContent).toContain("0 / 4000 characters");
    expect(view.querySelector<HTMLButtonElement>(".inbox-submit")?.textContent).toBe("Send");
    expect(view.textContent).toContain(
      "Queued — the agent picks this up when running; queued does not mean delivered/acked.",
    );
    document.body.replaceChildren();
  });

  it("submits the textarea value and reports draft edits through the handlers", () => {
    const handlers = overviewHandlers();
    const view = overviewView(overviewModel(), handlers);
    document.body.append(view);
    const textarea = view.querySelector<HTMLTextAreaElement>("textarea#inbox-message")!;
    textarea.value = "hi agent";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(handlers.onInboxDraftChange).toHaveBeenCalledWith("hi agent");
    view.querySelector<HTMLFormElement>(".inbox-compose-form")!.requestSubmit();
    expect(handlers.onSubmitInbox).toHaveBeenCalledWith("hi agent");
    document.body.replaceChildren();
  });

  it("shows the confirmed row as Queued with its verbatim pending status and a New message reset", () => {
    const handlers = overviewHandlers();
    const confirmed = inboxRow({ id: 21, status: "pending" });
    const view = overviewView(
      overviewModel({
        inboxCompose: emptyCompose({
          status: "queued",
          draft: "hello agent",
          lockedMessage: "hello agent",
          dedupKey: "key-1",
          confirmed,
        }),
        inboxSent: [confirmed],
      }),
      handlers,
    );
    document.body.append(view);
    const panel = view.querySelector(".inbox-queued")!;
    expect(panel.textContent).toContain("Queued");
    expect(panel.querySelector<HTMLElement>(".inbox-status")?.textContent).toBe("Queued");
    expect(panel.querySelector<HTMLElement>(".inbox-status")?.dataset.status).toBe("pending");
    expect(panel.textContent).toContain("hello agent");
    expect(view.querySelector("textarea#inbox-message")).toBeNull();
    view.querySelector<HTMLButtonElement>(".inbox-new-message")!.click();
    expect(handlers.onNewInboxMessage).toHaveBeenCalledTimes(1);
    document.body.replaceChildren();
  });

  it("shows an uncertain send read-only with a Retry button that reuses the action", () => {
    const handlers = overviewHandlers();
    const view = overviewView(
      overviewModel({
        inboxCompose: emptyCompose({
          status: "uncertain",
          draft: "maybe sent",
          lockedMessage: "maybe sent",
          dedupKey: "key-1",
          error: "Your message could not be confirmed. Please try again.",
        }),
      }),
      handlers,
    );
    document.body.append(view);
    const textarea = view.querySelector<HTMLTextAreaElement>("textarea#inbox-message")!;
    expect(textarea.value).toBe("maybe sent");
    expect(textarea.readOnly).toBe(true);
    expect(view.querySelector(".inbox-error")?.textContent).toContain("could not be confirmed");
    expect(view.querySelector(".inbox-submit")).toBeNull();
    view.querySelector<HTMLButtonElement>(".inbox-retry")!.click();
    expect(handlers.onRetryInbox).toHaveBeenCalledTimes(1);
    document.body.replaceChildren();
  });

  it("shows a conflict read-only with the stored message and never offers the overwriting send", () => {
    const handlers = overviewHandlers();
    const view = overviewView(
      overviewModel({
        inboxCompose: emptyCompose({
          status: "conflict",
          draft: "loser text",
          lockedMessage: "loser text",
          dedupKey: "key-1",
          conflict: inboxRow({ id: 42, message: "stored first", dedupKey: "key-1" }),
        }),
      }),
      handlers,
    );
    document.body.append(view);
    const panel = view.querySelector(".inbox-conflict")!;
    expect(panel.textContent).toContain("different message");
    expect(panel.textContent).toContain("stored first");
    const textarea = panel.querySelector<HTMLTextAreaElement>("textarea#inbox-message")!;
    expect(textarea.value).toBe("loser text");
    expect(textarea.readOnly).toBe(true);
    expect(view.querySelector(".inbox-submit")).toBeNull();
    document.body.replaceChildren();
  });

  it("renders sent rows with status chips: pending as Queued, delivered/acked near-verbatim, timestamps present", () => {
    const rows = [
      inboxRow({ id: 3, message: "newest pending", status: "pending" }),
      inboxRow({ id: 2, message: "delivered one", status: "delivered" }),
      inboxRow({ id: 1, message: "acked one", status: "acked" }),
    ];
    const view = overviewView(overviewModel({ inboxSent: rows }), overviewHandlers());
    document.body.append(view);
    const chips = [...view.querySelectorAll<HTMLElement>(".inbox-sent-section .inbox-status")];
    expect(chips.map((chip) => [chip.dataset.status, chip.textContent])).toEqual([
      ["pending", "Queued"],
      ["delivered", "delivered"],
      ["acked", "acked"],
    ]);
    const firstRow = view.querySelector(".inbox-row")!;
    expect(firstRow.textContent).toContain("newest pending");
    expect(firstRow.querySelector("time")?.textContent).toBe("2026-12-20T10:00:00.000Z");
    expect(view.querySelectorAll(".inbox-row")).toHaveLength(3);
    document.body.replaceChildren();
  });
});
