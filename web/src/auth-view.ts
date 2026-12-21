import type { ResendConfirmationResult, SignUpResult } from "./session";

export type AuthMode = "sign-in" | "sign-up";

export interface AuthHandlers {
  onSignIn(email: string, password: string): Promise<string | null>;
  onSignUp(email: string, password: string): Promise<SignUpResult>;
  onResendConfirmation(email: string): Promise<ResendConfirmationResult>;
}

export interface AuthViewOptions {
  mode?: AuthMode;
  notice?: string | null;
  signUpEnabled?: boolean;
  /** Email from the just-attempted sign-up (memory only), for resend. */
  confirmationEmail?: string | null;
  onModeChange?(mode: AuthMode): void;
}

const CONFIRMATION_SENT_NOTICE =
  "Confirmation email sent. Check your email for a confirmation link, then sign in.";

function element<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tagName);
  node.className = className;
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

const SIGN_IN_INTRO_ENABLED =
  "Sign in with your account. New here? Create an account below — after signing in you can create your own workspace or join one with an invite code.";
const SIGN_IN_INTRO_DISABLED =
  "Sign in with the account provisioned for you. Registration is currently disabled on this project; an administrator creates accounts and grants workspace access.";
const SIGN_UP_INTRO =
  "Create an account with email and password. If email confirmation is required, a confirmation link arrives by email. Creating an account does not by itself grant workspace access — after signing in, create a workspace or join one with an invite code from its owner or a member.";


/**
 * The signed-out auth screen: password sign-in plus self-registration
 * behind a mode toggle. Registration creates an account only; the
 * session manager decides what a sign-up attempt means (signed in
 * immediately, confirmation pending, or an honest error) and this view
 * renders exactly that outcome.
 */
export function authView(
  error: string | null,
  handlers: AuthHandlers,
  options?: AuthViewOptions,
): HTMLElement {
  const signUpEnabled = options?.signUpEnabled ?? true;
  // A confirmation notice means registration just completed: land the
  // user on the sign-in form the notice tells them to use next.
  let mode: AuthMode =
    signUpEnabled && !options?.notice ? (options?.mode ?? "sign-in") : "sign-in";

  const section = element("section", "view");
  const heading = element("h1", "view-heading", mode === "sign-up" ? "Create account" : "Sign in");
  const intro = element(
    "p",
    "view-text",
    mode === "sign-up" ? SIGN_UP_INTRO : signUpEnabled ? SIGN_IN_INTRO_ENABLED : SIGN_IN_INTRO_DISABLED,
  );
  section.append(heading, intro);

  let signInToggle: HTMLButtonElement | null = null;
  let signUpToggle: HTMLButtonElement | null = null;
  if (signUpEnabled) {
    signInToggle = element("button", "auth-mode-button", "Sign in");
    signInToggle.type = "button";
    signUpToggle = element("button", "auth-mode-button", "Create account");
    signUpToggle.type = "button";
    const toggleRow = element("div", "auth-mode-toggle");
    toggleRow.setAttribute("role", "group");
    toggleRow.setAttribute("aria-label", "Choose sign-in or create account");
    toggleRow.append(signInToggle, signUpToggle);
    section.append(toggleRow);
  }

  const form = element("form", "auth-form");
  const emailInput = document.createElement("input");
  emailInput.className = "auth-input";
  emailInput.type = "email";
  emailInput.name = "email";
  emailInput.autocomplete = "email";
  emailInput.required = true;
  emailInput.placeholder = "Email";

  const passwordInput = document.createElement("input");
  passwordInput.className = "auth-input";
  passwordInput.type = "password";
  passwordInput.name = "password";
  passwordInput.autocomplete = mode === "sign-up" ? "new-password" : "current-password";
  passwordInput.required = true;
  passwordInput.placeholder = "Password";

  const submit = element("button", "auth-button", mode === "sign-up" ? "Create account" : "Sign in");
  submit.type = "submit";

  const errorBox = element("p", "auth-error");
  errorBox.setAttribute("role", "alert");
  if (error !== null) {
    errorBox.textContent = error;
  } else {
    errorBox.hidden = true;
  }

  const noticeBox = element("p", "view-text auth-notice");
  noticeBox.setAttribute("role", "status");
  if (options?.notice) {
    noticeBox.textContent = options.notice;
  } else {
    noticeBox.hidden = true;
  }

  // Held in memory only for the resend affordance: never persisted,
  // logged, or rendered. Set from the just-attempted sign-up (or
  // handed in on a fresh render after a session-state notice).
  let pendingConfirmationEmail: string | null = options?.confirmationEmail ?? null;

  const resendButton = element(
    "button",
    "auth-button auth-button-secondary",
    "Resend confirmation email",
  );
  resendButton.type = "button";
  resendButton.hidden = !(pendingConfirmationEmail !== null && Boolean(options?.notice));

  form.append(emailInput, passwordInput, errorBox, noticeBox, resendButton, submit);

  function showNotice(text: string): void {
    noticeBox.hidden = false;
    noticeBox.textContent = text;
    resendButton.hidden = pendingConfirmationEmail === null;
  }

  function setMode(next: AuthMode): void {
    mode = next;
    heading.textContent = next === "sign-up" ? "Create account" : "Sign in";
    intro.textContent =
      next === "sign-up" ? SIGN_UP_INTRO : signUpEnabled ? SIGN_IN_INTRO_ENABLED : SIGN_IN_INTRO_DISABLED;
    passwordInput.autocomplete = next === "sign-up" ? "new-password" : "current-password";
    submit.textContent = next === "sign-up" ? "Create account" : "Sign in";
    errorBox.hidden = true;
    errorBox.textContent = "";
    noticeBox.hidden = true;
    noticeBox.textContent = "";
    resendButton.hidden = true;
    signInToggle?.setAttribute("aria-pressed", String(next === "sign-in"));
    signUpToggle?.setAttribute("aria-pressed", String(next === "sign-up"));
    options?.onModeChange?.(next);
  }

  signInToggle?.setAttribute("aria-pressed", String(mode === "sign-in"));
  signUpToggle?.setAttribute("aria-pressed", String(mode === "sign-up"));
  signInToggle?.addEventListener("click", () => setMode("sign-in"));
  signUpToggle?.addEventListener("click", () => setMode("sign-up"));

  function lockForm(pendingLabel: string): void {
    // Pending state: lock the form so a double submit cannot race itself.
    // The password lives only in this input; it is never rendered into the
    // page, logged, or echoed back in an error.
    emailInput.disabled = true;
    passwordInput.disabled = true;
    submit.disabled = true;
    submit.textContent = pendingLabel;
    if (signInToggle !== null) signInToggle.disabled = true;
    if (signUpToggle !== null) signUpToggle.disabled = true;
  }

  function unlockForm(): void {
    emailInput.disabled = false;
    passwordInput.disabled = false;
    submit.disabled = false;
    submit.textContent = mode === "sign-up" ? "Create account" : "Sign in";
    if (signInToggle !== null) signInToggle.disabled = false;
    if (signUpToggle !== null) signUpToggle.disabled = false;
  }

  function showError(message: string): void {
    errorBox.hidden = false;
    errorBox.textContent = message;
  }

  resendButton.addEventListener("click", () => {
    if (pendingConfirmationEmail === null) {
      return;
    }
    const email = pendingConfirmationEmail;
    resendButton.disabled = true;
    resendButton.textContent = "Sending…";
    errorBox.hidden = true;
    errorBox.textContent = "";
    void (async () => {
      try {
        const result = await handlers.onResendConfirmation(email);
        if (result.status === "sent") {
          showNotice(CONFIRMATION_SENT_NOTICE);
        } else {
          showError(result.error);
        }
      } catch {
        showError("Could not send the confirmation email. Check your connection and try again.");
      }
      resendButton.disabled = false;
      resendButton.textContent = "Resend confirmation email";
    })();
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const email = emailInput.value;
    const password = passwordInput.value;
    const signingUp = mode === "sign-up";
    lockForm(signingUp ? "Creating account…" : "Signing in…");
    void (async () => {
      try {
        if (signingUp) {
          const result = await handlers.onSignUp(email, password);
          if (result.status === "error") {
            showError(result.error);
            unlockForm();
            passwordInput.value = "";
            passwordInput.focus();
            return;
          }
          if (result.status === "confirmation-pending") {
            passwordInput.value = "";
            pendingConfirmationEmail = email;
            setMode("sign-in");
            showNotice(result.notice);
            unlockForm();
            return;
          }
          // Signed in: stay locked; the session state change re-renders
          // the signed-in flow in place of this form.
          return;
        }
        const submitError = await handlers.onSignIn(email, password);
        if (submitError !== null) {
          showError(submitError);
          unlockForm();
          passwordInput.value = "";
          passwordInput.focus();
        }
      } catch {
        showError(
          signingUp
            ? "Sign-up failed. Check your connection and try again."
            : "Sign-in failed. Check your connection and try again.",
        );
        unlockForm();
        passwordInput.value = "";
      }
    })();
  });

  section.append(form);
  return section;
}
