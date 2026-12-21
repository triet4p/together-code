import { describe, expect, it, vi } from "vitest";
import { authView, type AuthHandlers } from "./auth-view";
import type { ResendConfirmationResult, SignUpResult } from "./session";

function handlers(overrides?: Partial<AuthHandlers>): AuthHandlers {
  return {
    onSignIn: vi.fn(async () => null),
    onSignUp: vi.fn(async (): Promise<SignUpResult> => ({ status: "signed-in" })),
    onResendConfirmation: vi.fn(
      async (): Promise<ResendConfirmationResult> => ({ status: "sent" }),
    ),
    ...overrides,
  };
}

function resendButton(view: HTMLElement): HTMLButtonElement {
  return [...view.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.includes("confirmation email") && b.type === "button",
  )!;
}

async function signUpToPending(view: HTMLElement): Promise<void> {
  [...view.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.textContent === "Create account" && b.type === "button")!
    .dispatchEvent(new Event("click", { bubbles: true }));
  submitForm(view, "new@example.test", "new-password-value");
  await flush();
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function submitForm(view: HTMLElement, email: string, password: string): void {
  const form = view.querySelector("form")!;
  view.querySelector<HTMLInputElement>('input[name="email"]')!.value = email;
  view.querySelector<HTMLInputElement>('input[name="password"]')!.value = password;
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

describe("auth view sign-in", () => {
  it("submits email and password to the handler and shows its error without echoing the password", async () => {
    const onSignIn = vi.fn(async () => "Invalid login credentials");
    const view = authView(null, handlers({ onSignIn }));
    document.body.append(view);

    submitForm(view, "owner@example.test", "secret-password-value");
    await flush();

    expect(onSignIn).toHaveBeenCalledWith("owner@example.test", "secret-password-value");
    const alert = view.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Invalid login credentials");
    expect(alert?.textContent).not.toContain("secret-password-value");
    expect(view.querySelector<HTMLInputElement>('input[name="password"]')!.value).toBe("");
    document.body.replaceChildren();
  });

  it("disables the form while a submit is pending", async () => {
    const pending = Promise.withResolvers<string | null>();
    const onSignIn = vi.fn(() => pending.promise);
    const view = authView(null, handlers({ onSignIn }));
    document.body.append(view);

    submitForm(view, "owner@example.test", "secret-password-value");

    expect(view.querySelector<HTMLInputElement>('input[name="email"]')!.disabled).toBe(true);
    expect(view.querySelector<HTMLButtonElement>('button[type="submit"]')!.textContent).toContain(
      "Signing in",
    );

    pending.resolve(null);
    await pending.promise;
    document.body.replaceChildren();
  });
});

describe("auth view mode toggle", () => {
  it("switches between sign-in and create-account modes", async () => {
    const onModeChange = vi.fn();
    const view = authView(null, handlers(), { onModeChange });
    document.body.append(view);

    expect(view.querySelector("h1")?.textContent).toBe("Sign in");
    const buttons = [...view.querySelectorAll<HTMLButtonElement>("button")];
    const createToggle = buttons.find((b) => b.textContent === "Create account" && b.type === "button");
    const signInToggle = buttons.find((b) => b.textContent === "Sign in" && b.type === "button");
    expect(createToggle).toBeDefined();
    expect(signInToggle?.getAttribute("aria-pressed")).toBe("true");

    createToggle!.dispatchEvent(new Event("click", { bubbles: true }));
    expect(view.querySelector("h1")?.textContent).toBe("Create account");
    expect(view.querySelector<HTMLButtonElement>('button[type="submit"]')?.textContent).toBe(
      "Create account",
    );
    expect(view.querySelector<HTMLInputElement>('input[name="password"]')?.autocomplete).toBe(
      "new-password",
    );
    expect(view.textContent).toContain("does not by itself grant workspace access");
    expect(signInToggle!.getAttribute("aria-pressed")).toBe("false");
    expect(createToggle!.getAttribute("aria-pressed")).toBe("true");
    expect(onModeChange).toHaveBeenCalledWith("sign-up");

    signInToggle!.dispatchEvent(new Event("click", { bubbles: true }));
    expect(view.querySelector("h1")?.textContent).toBe("Sign in");
    expect(onModeChange).toHaveBeenCalledWith("sign-in");
    document.body.replaceChildren();
  });

  it("hides registration and says so when sign-up is disabled on the project", async () => {
    const onSignIn = vi.fn(async () => null);
    const view = authView(null, handlers({ onSignIn }), { signUpEnabled: false });
    document.body.append(view);

    const buttons = [...view.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).not.toContain("Create account");
    expect(view.textContent).toContain("Registration is currently disabled");

    submitForm(view, "owner@example.test", "owner-pass");
    await flush();
    expect(onSignIn).toHaveBeenCalledWith("owner@example.test", "owner-pass");
    document.body.replaceChildren();
  });
});

describe("auth view sign-up outcomes", () => {
  it("confirmation pending shows the notice and returns to sign-in mode without signing in", async () => {
    const notice = "Account created. Check your email for a confirmation link, then sign in.";
    const onSignUp = vi.fn(async (): Promise<SignUpResult> => ({
      status: "confirmation-pending",
      notice,
    }));
    const view = authView(null, handlers({ onSignUp }));
    document.body.append(view);

    [...view.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent === "Create account" && b.type === "button")!
      .dispatchEvent(new Event("click", { bubbles: true }));
    submitForm(view, "new@example.test", "new-password-value");
    await flush();

    expect(onSignUp).toHaveBeenCalledWith("new@example.test", "new-password-value");
    const statusBox = view.querySelector<HTMLElement>('[role="status"]');
    expect(statusBox?.textContent).toBe(notice);
    expect(statusBox?.hidden).toBe(false);
    expect(view.querySelector("h1")?.textContent).toBe("Sign in");
    expect(view.querySelector<HTMLInputElement>('input[name="password"]')!.value).toBe("");
    expect(view.querySelector<HTMLInputElement>('input[name="email"]')!.disabled).toBe(false);
    document.body.replaceChildren();
  });

  it("an error shows inline, keeps sign-up mode, and leaves the form usable", async () => {
    const onSignUp = vi.fn(async (): Promise<SignUpResult> => ({
      status: "error",
      error: "Password should be at least 6 characters",
    }));
    const view = authView(null, handlers({ onSignUp }));
    document.body.append(view);

    [...view.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent === "Create account" && b.type === "button")!
      .dispatchEvent(new Event("click", { bubbles: true }));
    submitForm(view, "new@example.test", "short");
    await flush();

    const alert = view.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Password should be at least 6 characters");
    expect(view.querySelector("h1")?.textContent).toBe("Create account");
    const email = view.querySelector<HTMLInputElement>('input[name="email"]')!;
    const password = view.querySelector<HTMLInputElement>('input[name="password"]')!;
    const submit = view.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(email.disabled).toBe(false);
    expect(password.disabled).toBe(false);
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe("Create account");
    expect(password.value).toBe("");
    document.body.replaceChildren();
  });

  it("retrigger after an expired link: notice offers resend, which updates the notice when sent", async () => {
    const notice = "Account created. Check your email for a confirmation link, then sign in.";
    const onSignUp = vi.fn(async (): Promise<SignUpResult> => ({
      status: "confirmation-pending",
      notice,
    }));
    const onResendConfirmation = vi.fn(
      async (): Promise<ResendConfirmationResult> => ({ status: "sent" }),
    );
    const view = authView(null, handlers({ onSignUp, onResendConfirmation }));
    document.body.append(view);

    await signUpToPending(view);
    const button = resendButton(view);
    expect(button.hidden).toBe(false);

    button.dispatchEvent(new Event("click", { bubbles: true }));
    await flush();

    expect(onResendConfirmation).toHaveBeenCalledWith("new@example.test");
    const statusBox = view.querySelector<HTMLElement>('[role="status"]');
    expect(statusBox?.textContent).toContain("Confirmation email sent");
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Resend confirmation email");
    document.body.replaceChildren();
  });

  it("resend shows a sending state, then an inline error leaves the button usable", async () => {
    const notice = "Account created. Check your email for a confirmation link, then sign in.";
    const onSignUp = vi.fn(async (): Promise<SignUpResult> => ({
      status: "confirmation-pending",
      notice,
    }));
    const pending = Promise.withResolvers<ResendConfirmationResult>();
    const onResendConfirmation = vi.fn(() => pending.promise);
    const view = authView(null, handlers({ onSignUp, onResendConfirmation }));
    document.body.append(view);

    await signUpToPending(view);
    const button = resendButton(view);
    button.dispatchEvent(new Event("click", { bubbles: true }));

    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain("Sending");

    pending.resolve({
      status: "error",
      error: "Please wait a moment before requesting another confirmation email.",
    });
    await flush();

    const alert = view.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("wait a moment");
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Resend confirmation email");
    // The confirmation notice itself is untouched by a failed resend.
    expect(view.querySelector<HTMLElement>('[role="status"]')?.textContent).toBe(notice);
    document.body.replaceChildren();
  });

  it("offers resend on a fresh render only when the attempted email is handed in", () => {
    const notice = "Account created. Check your email for a confirmation link, then sign in.";
    const withEmail = authView(null, handlers(), { notice, confirmationEmail: "new@example.test" });
    document.body.append(withEmail);
    expect(resendButton(withEmail).hidden).toBe(false);
    document.body.replaceChildren();

    const withoutEmail = authView(null, handlers(), { notice });
    document.body.append(withoutEmail);
    expect(resendButton(withoutEmail).hidden).toBe(true);
    document.body.replaceChildren();
  });

  it("renders a notice handed in from session state on a fresh render, in sign-in mode", () => {
    const notice = "Account created. Check your email for a confirmation link, then sign in.";
    const view = authView(null, handlers(), { notice, mode: "sign-up" });
    document.body.append(view);
    const statusBox = view.querySelector<HTMLElement>('[role="status"]');
    expect(statusBox?.textContent).toBe(notice);
    expect(statusBox?.hidden).toBe(false);
    expect(view.querySelector("h1")?.textContent).toBe("Sign in");
    document.body.replaceChildren();
  });
});
