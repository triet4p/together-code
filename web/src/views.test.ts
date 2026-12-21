import { describe, expect, it, vi } from "vitest";
import { unauthorizedView } from "./views";

describe("unauthorized view", () => {
  it("explains no-access, names the account, and offers retry and sign-out without placeholder content", () => {
    const handlers = { onSignOut: vi.fn(), onRetry: vi.fn() };
    const view = unauthorizedView(
      { id: "u-1", email: "none@example.test" },
      "no-membership",
      null,
      handlers,
    );
    const text = view.textContent ?? "";
    expect(text).toContain("No workspace access");
    expect(text).toContain("none@example.test");
    expect(text).toContain("does not by itself grant workspace access");
    expect(text).not.toContain("This is still the placeholder shell");
    expect(text).not.toContain("Authorized workspaces");

    const buttons = [...view.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Sign out");
    expect(buttons).toContain("Retry access check");
  });
});
