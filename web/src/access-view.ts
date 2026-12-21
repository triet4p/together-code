import {
  INVITE_CODE_GENERIC_ERROR,
  type CreateWorkspaceResult,
  type JoinWorkspaceResult,
  type SessionUserRef,
} from "./session";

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

/**
 * The signed-in-but-no-access screen. In the no-membership state it
 * offers the two self-service paths (join by invite code, create a
 * workspace) alongside retry and sign-out; a probe-error keeps only
 * retry and sign-out because membership may already exist. Rendered
 * only for an authenticated session — these forms never appear for a
 * signed-out visitor.
 */
export function unauthorizedView(
  user: SessionUserRef,
  reason: "no-membership" | "probe-error",
  error: string | null,
  handlers: {
    onSignOut(): void;
    onRetry(): void;
    onJoinWorkspace?(code: string): Promise<JoinWorkspaceResult>;
    onCreateWorkspace?(name: string): Promise<CreateWorkspaceResult>;
  },
): HTMLElement {
  const section = element("section", "view");
  section.append(element("h1", "view-heading", "No workspace access"));
  const intro =
    reason === "no-membership"
      ? "This account is signed in, but it has not been granted access to any workspace. Creating an account does not by itself grant workspace access."
      : "This account is signed in, but workspace access could not be verified.";
  section.append(element("p", "view-text", intro));
  section.append(
    element("p", "view-text", `Signed in as ${user.email ?? user.id}.`),
  );
  if (reason === "probe-error" && error !== null) {
    section.append(element("p", "view-text", error));
  }
  section.append(
    element(
      "p",
      "view-text",
      reason === "no-membership"
        ? "Join a workspace with an invite code from its owner or a member, create your own workspace below, or ask an administrator to grant this account membership — then retry or sign in with a different account."
        : "Retry the access check, or sign in with a different account.",
    ),
  );

  if (reason === "no-membership") {
    if (handlers.onJoinWorkspace !== undefined) {
      const onJoin = handlers.onJoinWorkspace;
      section.append(
        element(
          "p",
          "view-text",
          "Have an invite code from a workspace owner or member? Enter it to join that workspace. A code grants membership in that one workspace only, and it can be used once.",
        ),
      );
      const joinForm = element("form", "auth-form");
      const codeInput = document.createElement("input");
      codeInput.className = "auth-input";
      codeInput.type = "text";
      codeInput.name = "invite-code";
      codeInput.autocomplete = "off";
      codeInput.required = true;
      codeInput.placeholder = "TC-XXXX-XXXX-XXXX-XXXX";
      codeInput.setAttribute("aria-label", "Invite code");
      const joinError = element("p", "auth-error");
      joinError.setAttribute("role", "alert");
      joinError.hidden = true;
      const joinSubmit = element("button", "auth-button", "Join workspace");
      joinSubmit.type = "submit";
      joinForm.append(codeInput, joinError, joinSubmit);
      joinForm.addEventListener("submit", (event) => {
        event.preventDefault();
        // The code is a credential: read it for this one submission,
        // never persist or render it, and clear the field on any
        // outcome so it does not linger in the DOM.
        const code = codeInput.value;
        codeInput.value = "";
        codeInput.disabled = true;
        joinSubmit.disabled = true;
        joinSubmit.textContent = "Joining…";
        void (async () => {
          let result: JoinWorkspaceResult;
          try {
            result = await onJoin(code);
          } catch {
            result = { status: "error", error: INVITE_CODE_GENERIC_ERROR };
          }
          if (result.status === "joined") {
            // Stay locked; the session state change replaces this view
            // with the workspace picker.
            return;
          }
          joinError.hidden = false;
          joinError.textContent = result.error;
          codeInput.disabled = false;
          joinSubmit.disabled = false;
          joinSubmit.textContent = "Join workspace";
          codeInput.focus();
        })();
      });
      section.append(joinForm);
    }

    if (handlers.onCreateWorkspace !== undefined) {
      const onCreate = handlers.onCreateWorkspace;
      section.append(
        element(
          "p",
          "view-text",
          "Or create your own workspace. You become its first member and can invite others. Agents appear after a daemon registers that workspace.",
        ),
      );
      const createForm = element("form", "auth-form");
      const nameInput = document.createElement("input");
      nameInput.className = "auth-input";
      nameInput.type = "text";
      nameInput.name = "workspace-name";
      nameInput.autocomplete = "off";
      nameInput.required = true;
      nameInput.maxLength = 80;
      nameInput.placeholder = "Workspace name";
      nameInput.setAttribute("aria-label", "Workspace name");
      const createError = element("p", "auth-error");
      createError.setAttribute("role", "alert");
      createError.hidden = true;
      const createSubmit = element("button", "auth-button", "Create workspace");
      createSubmit.type = "submit";
      createForm.append(nameInput, createError, createSubmit);
      createForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const name = nameInput.value;
        nameInput.disabled = true;
        createSubmit.disabled = true;
        createSubmit.textContent = "Creating…";
        void (async () => {
          let result: CreateWorkspaceResult;
          try {
            result = await onCreate(name);
          } catch {
            result = {
              status: "error",
              error: "Could not create the workspace. Please try again.",
            };
          }
          if (result.status === "created") {
            return;
          }
          createError.hidden = false;
          createError.textContent = result.error;
          nameInput.disabled = false;
          createSubmit.disabled = false;
          createSubmit.textContent = "Create workspace";
          nameInput.focus();
        })();
      });
      section.append(createForm);
    }
  }

  const retry = element("button", "auth-button", "Retry access check");
  retry.type = "button";
  retry.addEventListener("click", () => {
    handlers.onRetry();
  });
  const signOut = element("button", "auth-button auth-button-secondary", "Sign out");
  signOut.type = "button";
  signOut.addEventListener("click", () => {
    handlers.onSignOut();
  });
  const actions = element("div", "auth-actions");
  actions.append(retry, signOut);
  section.append(actions);
  return section;
}
