import { describe, expect, it, vi } from "vitest";
import { settingsView, unauthorizedView } from "./views";
import { authView } from "./auth-view";
import type { PublicConfig } from "./config";
import type {
  CreateWorkspaceResult,
  JoinWorkspaceResult,
  MintInviteResult,
} from "./session";

const USER = { id: "u-1", email: "none@example.test" };

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function submitNamedForm(view: HTMLElement, inputName: string): void {
  const input = view.querySelector<HTMLInputElement>(`input[name="${inputName}"]`)!;
  const form = input.closest("form")!;
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

describe("unauthorized view", () => {
  it("explains no-access, names the account, and offers retry and sign-out without placeholder content", () => {
    const handlers = { onSignOut: vi.fn(), onRetry: vi.fn() };
    const view = unauthorizedView(USER, "no-membership", null, handlers);
    const text = view.textContent ?? "";
    expect(text).toContain("No workspace access");
    expect(text).toContain("none@example.test");
    expect(text).toContain("does not by itself grant workspace access");
    expect(text).not.toContain("This is still the placeholder shell");
    expect(text).not.toContain("Authorized workspaces");
    // Without join/create handlers wired, no credential form is offered.
    expect(view.querySelector('input[name="invite-code"]')).toBeNull();
    expect(view.querySelector('input[name="workspace-name"]')).toBeNull();

    const buttons = [...view.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Sign out");
    expect(buttons).toContain("Retry access check");
  });

  it("offers invite join and workspace creation in the no-membership state with honest copy", () => {
    const view = unauthorizedView(USER, "no-membership", null, {
      onSignOut: vi.fn(),
      onRetry: vi.fn(),
      onJoinWorkspace: vi.fn(async (): Promise<JoinWorkspaceResult> => ({
        status: "error",
        error: "x",
      })),
      onCreateWorkspace: vi.fn(async (): Promise<CreateWorkspaceResult> => ({
        status: "error",
        error: "x",
      })),
    });
    const text = view.textContent ?? "";
    expect(view.querySelector('input[name="invite-code"]')).not.toBeNull();
    expect(view.querySelector('input[name="workspace-name"]')).not.toBeNull();
    expect(text).toContain("invite code from a workspace owner or member");
    expect(text).toContain("grants membership in that one workspace only");
    expect(text).toContain("can be used once");
    expect(text).toContain("create your own workspace");
    expect(text).toContain("first member");
    expect(text).toContain("daemon registers that workspace");
  });

  it("invite submit locks while pending, clears the code, and a generic error re-enables the form", async () => {
    const pending = Promise.withResolvers<JoinWorkspaceResult>();
    const onJoinWorkspace = vi.fn(() => pending.promise);
    const view = unauthorizedView(USER, "no-membership", null, {
      onSignOut: vi.fn(),
      onRetry: vi.fn(),
      onJoinWorkspace,
      onCreateWorkspace: vi.fn(async (): Promise<CreateWorkspaceResult> => ({
        status: "error",
        error: "x",
      })),
    });
    document.body.append(view);
    const input = view.querySelector<HTMLInputElement>('input[name="invite-code"]')!;
    input.value = "TC-AAAA-BBBB-CCCC-DDDD";
    submitNamedForm(view, "invite-code");

    expect(onJoinWorkspace).toHaveBeenCalledWith("TC-AAAA-BBBB-CCCC-DDDD");
    // The credential does not linger in the field after submit.
    expect(input.value).toBe("");
    expect(input.disabled).toBe(true);
    const submit = view.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toContain("Joining");

    pending.resolve({
      status: "error",
      error: "Mã mời không hợp lệ hoặc đã hết hạn",
    });
    await flush();

    const alert = view.querySelector('[name="invite-code"]')!.closest("form")!
      .querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Mã mời không hợp lệ hoặc đã hết hạn");
    expect(alert?.textContent).not.toContain("TC-AAAA");
    expect(input.disabled).toBe(false);
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe("Join workspace");
    document.body.replaceChildren();
  });

  it("a successful join keeps the form locked for the session-driven re-render", async () => {
    const view = unauthorizedView(USER, "no-membership", null, {
      onSignOut: vi.fn(),
      onRetry: vi.fn(),
      onJoinWorkspace: vi.fn(async (): Promise<JoinWorkspaceResult> => ({
        status: "joined",
        workspaceId: "ws-joined",
      })),
    });
    document.body.append(view);
    view.querySelector<HTMLInputElement>('input[name="invite-code"]')!.value =
      "TC-AAAA-BBBB-CCCC-DDDD";
    submitNamedForm(view, "invite-code");
    await flush();

    const submit = view.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    expect(view.querySelector<HTMLInputElement>('input[name="invite-code"]')!.value).toBe("");
    document.body.replaceChildren();
  });

  it("create submit locks while pending; an error shows inline and keeps the name", async () => {
    const pending = Promise.withResolvers<CreateWorkspaceResult>();
    const onCreateWorkspace = vi.fn(() => pending.promise);
    const view = unauthorizedView(USER, "no-membership", null, {
      onSignOut: vi.fn(),
      onRetry: vi.fn(),
      onCreateWorkspace,
    });
    document.body.append(view);
    const input = view.querySelector<HTMLInputElement>('input[name="workspace-name"]')!;
    const submit = input.closest("form")!.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    input.value = "Mine";
    submitNamedForm(view, "workspace-name");

    expect(onCreateWorkspace).toHaveBeenCalledWith("Mine");
    expect(input.disabled).toBe(true);
    expect(submit.textContent).toContain("Creating");

    pending.resolve({ status: "error", error: "Could not create the workspace. Please try again." });
    await flush();
    const alert = input.closest("form")!.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Could not create the workspace. Please try again.");
    expect(input.disabled).toBe(false);
    expect(input.value).toBe("Mine");
    document.body.replaceChildren();
  });

  it("probe-error offers no join/create forms (membership may already exist)", () => {
    const view = unauthorizedView(USER, "probe-error", "network down", {
      onSignOut: vi.fn(),
      onRetry: vi.fn(),
      onJoinWorkspace: vi.fn(async (): Promise<JoinWorkspaceResult> => ({
        status: "error",
        error: "x",
      })),
      onCreateWorkspace: vi.fn(async (): Promise<CreateWorkspaceResult> => ({
        status: "error",
        error: "x",
      })),
    });
    expect(view.querySelector('input[name="invite-code"]')).toBeNull();
    expect(view.querySelector('input[name="workspace-name"]')).toBeNull();
    expect(view.textContent).toContain("network down");
  });

  it("the signed-out auth screen has no invite-code entry (unauthenticated cannot submit)", () => {
    const view = authView(null, {
      onSignIn: vi.fn(async () => null),
      onSignUp: vi.fn(async () => ({ status: "signed-in" as const })),
      onResendConfirmation: vi.fn(async () => ({ status: "sent" as const })),
    });
    expect(view.querySelector('input[name="invite-code"]')).toBeNull();
    expect(view.querySelector('input[name="workspace-name"]')).toBeNull();
  });
});

describe("settings invite minting", () => {
  const CONFIG: PublicConfig = {
    supabaseUrlConfigured: true,
    supabaseUrl: "https://example.test",
    publishableKey: "publishable-test-key",
    vapidPublicKey: null,
    configured: true,
  };
  const WORKSPACES = [{ id: "ws-a", displayName: "Alpha" }];

  it("shows no mint action without a handler", () => {
    const view = settingsView(CONFIG, USER, WORKSPACES);
    expect(view.textContent).not.toContain("Invite a member");
  });

  it("locks while minting, then shows the code once with expiry copy", async () => {
    const pending = Promise.withResolvers<MintInviteResult>();
    const view = settingsView(CONFIG, USER, WORKSPACES, {
      onMintInvite: vi.fn(() => pending.promise),
    });
    document.body.append(view);
    const mintButton = [...view.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "Invite member",
    )!;
    mintButton.dispatchEvent(new Event("click", { bubbles: true }));

    expect(mintButton.disabled).toBe(true);
    expect(mintButton.textContent).toContain("Creating invite");

    pending.resolve({ status: "minted", code: "TC-MINT-ED00-1234-5678" });
    await flush();

    expect(view.textContent).toContain("TC-MINT-ED00-1234-5678");
    expect(view.textContent).toContain("shown once");
    expect(view.textContent).toContain("expires in 7 days");
    expect(mintButton.disabled).toBe(false);
    expect(mintButton.textContent).toBe("Create another invite code");
    document.body.replaceChildren();
  });

  it("a mint error is shown generically and no code is displayed", async () => {
    const view = settingsView(CONFIG, USER, WORKSPACES, {
      onMintInvite: vi.fn(async (): Promise<MintInviteResult> => ({
        status: "error",
        error: "Could not create an invite code. Only a workspace member can invite others.",
      })),
    });
    document.body.append(view);
    [...view.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent === "Invite member")!
      .dispatchEvent(new Event("click", { bubbles: true }));
    await flush();

    const alerts = [...view.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
    expect(alerts).toContain(
      "Could not create an invite code. Only a workspace member can invite others.",
    );
    expect(view.querySelector("code")?.textContent ?? "").toBe("");
    document.body.replaceChildren();
  });
});
