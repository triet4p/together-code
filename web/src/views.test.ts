import { describe, expect, it, vi } from "vitest";
import { signInView, unauthorizedView } from "./views";

describe("sign-in view", () => {
  it("submits email and password to the handler and shows its error without echoing the password", async () => {
    const onSubmit = vi.fn(async () => "Invalid login credentials");
    const view = signInView(null, { onSubmit });
    document.body.append(view);

    const form = view.querySelector("form");
    const email = view.querySelector<HTMLInputElement>('input[name="email"]');
    const password = view.querySelector<HTMLInputElement>('input[name="password"]');
    expect(form).not.toBeNull();
    expect(email).not.toBeNull();
    expect(password).not.toBeNull();

    email!.value = "owner@example.test";
    password!.value = "secret-password-value";
    form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    // Flush the handler promise chain.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(onSubmit).toHaveBeenCalledWith("owner@example.test", "secret-password-value");
    const alert = view.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Invalid login credentials");
    expect(alert?.textContent).not.toContain("secret-password-value");
    // The failed submit clears the password field.
    expect(password!.value).toBe("");
    document.body.replaceChildren();
  });

  it("disables the form while a submit is pending", async () => {
    const pending = Promise.withResolvers<string | null>();
    const onSubmit = vi.fn(() => pending.promise);
    const view = signInView(null, { onSubmit });
    document.body.append(view);

    const form = view.querySelector("form")!;
    const email = view.querySelector<HTMLInputElement>('input[name="email"]')!;
    const password = view.querySelector<HTMLInputElement>('input[name="password"]')!;
    const submit = view.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    email.value = "owner@example.test";
    password.value = "secret-password-value";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(email.disabled).toBe(true);
    expect(password.disabled).toBe(true);
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toContain("Signing in");

    pending.resolve(null);
    await pending.promise;
    document.body.replaceChildren();
  });
});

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
    expect(text).not.toContain("This is still the placeholder shell");
    expect(text).not.toContain("Authorized workspaces");

    const buttons = [...view.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Sign out");
    expect(buttons).toContain("Retry access check");
  });
});
