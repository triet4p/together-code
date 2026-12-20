import type { PublicConfig } from "./config";
import type { SessionUserRef, WorkspaceRef } from "./session";
import {
  deriveAgentHealth,
  formatRelativeAge,
  parseHeartbeatMs,
  workspacePickerLabel,
  type AgentHealthRow,
  type AgentsLoadState,
} from "./workspaces";

function element<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tagName);
  el.className = className;
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

function placeholderView(heading: string, paragraphs: readonly string[]): HTMLElement {
  const section = element("section", "view");
  section.append(element("h1", "view-heading", heading));
  for (const text of paragraphs) {
    section.append(element("p", "view-text", text));
  }
  return section;
}

export interface OverviewHandlers {
  onSelectWorkspace(workspaceId: string): void;
  onRetryAgents(): void;
}

export interface OverviewModel {
  workspaces: readonly WorkspaceRef[];
  selection: WorkspaceRef | null;
  agents: readonly AgentHealthRow[];
  agentsState: AgentsLoadState;
  agentsError: string | null;
  nowMs: number;
}

// Protected content. Rendered only in the signed-in state, with the
// selection already resolved against the visible workspaces by the store.
export function overviewView(model: OverviewModel, handlers: OverviewHandlers): HTMLElement {
  const view = element("section", "view");
  view.append(element("h1", "view-heading", "Overview"));

  if (model.workspaces.length === 0) {
    view.append(
      element(
        "p",
        "view-text",
        "No workspaces are assigned to this account. Ask an administrator to grant access, then sign in again.",
      ),
    );
    return view;
  }

  const selection =
    model.selection !== null &&
    model.workspaces.some((candidate) => candidate.id === model.selection!.id)
      ? model.workspaces.find((candidate) => candidate.id === model.selection!.id)!
      : model.workspaces[0]!;

  const pickerRow = element("div", "workspace-picker-row");
  const pickerLabel = element("label", "workspace-picker-label", "Workspace");
  pickerLabel.htmlFor = "workspace-picker";
  const picker = element("select", "workspace-picker");
  picker.id = "workspace-picker";
  picker.setAttribute("aria-label", "Workspace");
  for (const workspace of model.workspaces) {
    const option = element("option", "", workspacePickerLabel(workspace, model.workspaces));
    option.value = workspace.id;
    option.selected = workspace.id === selection.id;
    picker.append(option);
  }
  picker.addEventListener("change", () => {
    handlers.onSelectWorkspace(picker.value);
  });
  pickerRow.append(pickerLabel, picker);
  view.append(pickerRow);

  const selectedHeading = element("h2", "view-subheading", selection.displayName ?? selection.id);
  view.append(selectedHeading);
  const idLine = element("p", "workspace-id-line");
  idLine.append(element("span", "", "Workspace ID "));
  const idCode = element("code", "workspace-id", selection.id);
  idLine.append(idCode);
  view.append(idLine);

  view.append(element("h2", "view-subheading", "Agents"));

  const agentsSection = element("div", "agents-section");
  if (model.agentsState === "loading") {
    agentsSection.append(element("p", "view-text", "Loading agents…"));
  } else if (model.agentsState === "error") {
    const alert = element("p", "auth-error", `Could not load agents: ${model.agentsError ?? "unknown error"}`);
    alert.setAttribute("role", "alert");
    agentsSection.append(alert);
    const retry = element("button", "auth-button auth-button-secondary agents-retry", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => {
      handlers.onRetryAgents();
    });
    agentsSection.append(retry);
  } else if (model.agents.length === 0) {
    const empty = element("p", "view-text agents-empty");
    const strong = element("strong", "", "No agents seen yet");
    empty.append(strong, document.createTextNode(
      ". Agents appear here after a connected session sends its first heartbeat.",
    ));
    agentsSection.append(empty);
  } else {
    const list = element("ul", "agent-list");
    for (const agent of model.agents) {
      const derived = deriveAgentHealth(agent, model.nowMs);
      const row = element("li", "agent-row");
      row.dataset.agentId = agent.agentId;
      row.dataset.persistedStatus = derived.persistedStatus;
      row.dataset.health = derived.effective;
      row.append(element("span", "agent-role", agent.role || "—"));
      row.append(element("span", "agent-id", agent.agentId));
      const status = element(
        "span",
        `agent-status agent-status-${derived.effective.replace(/[^a-z_]/g, "-")}`,
        derived.label,
      );
      row.append(status);
      const heartbeatMs = parseHeartbeatMs(agent.lastHeartbeatAt);
      const time = element("time", "agent-last-seen", formatRelativeAge(agent.lastHeartbeatAt, model.nowMs));
      if (heartbeatMs === null) {
        time.title = "No heartbeat recorded";
      } else {
        const iso = new Date(heartbeatMs).toISOString();
        time.dateTime = iso;
        time.title = iso;
      }
      row.append(time);
      list.append(row);
    }
    agentsSection.append(list);
  }
  view.append(agentsSection);
  return view;
}

// Protected placeholder content. Rendered only in the signed-in state.
export function settingsView(
  config: PublicConfig,
  user: SessionUserRef,
  workspaces: readonly WorkspaceRef[],
): HTMLElement {
  const view = placeholderView("Settings", [
    "Settings is still an inert placeholder. There are no preferences to save yet.",
  ]);

  const facts = element("dl", "fact-list");
  const rows: readonly (readonly [string, string])[] = [
    ["Public project URL configured", config.supabaseUrlConfigured ? "Yes" : "No"],
    ["Sign-in", user.email ?? user.id],
    ["Authorized workspaces", String(workspaces.length)],
    ["Saved preferences", "None — nothing is stored"],
  ];
  for (const [term, value] of rows) {
    facts.append(element("dt", "fact-term", term));
    facts.append(element("dd", "fact-value", value));
  }
  view.append(facts);
  view.append(
    element(
      "p",
      "view-text",
      "Local public configuration comes from a `.env.local` file copied from `.env.example`.",
    ),
  );
  return view;
}

export interface SignInHandlers {
  onSubmit(email: string, password: string): Promise<string | null>;
}

export function signInView(error: string | null, handlers: SignInHandlers): HTMLElement {
  const section = element("section", "view");
  section.append(element("h1", "view-heading", "Sign in"));
  section.append(
    element(
      "p",
      "view-text",
      "Sign in with the owner account provisioned for you. There is no self sign-up: an administrator creates the account and grants workspace access.",
    ),
  );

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
  passwordInput.autocomplete = "current-password";
  passwordInput.required = true;
  passwordInput.placeholder = "Password";

  const submit = element("button", "auth-button", "Sign in");
  submit.type = "submit";

  const errorBox = element("p", "auth-error");
  errorBox.setAttribute("role", "alert");
  if (error !== null) {
    errorBox.textContent = error;
  } else {
    errorBox.hidden = true;
  }

  form.append(emailInput, passwordInput, errorBox, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const email = emailInput.value;
    const password = passwordInput.value;
    // Pending state: lock the form so a double submit cannot race itself.
    // The password lives only in this input; it is never rendered into the
    // page, logged, or echoed back in an error.
    emailInput.disabled = true;
    passwordInput.disabled = true;
    submit.disabled = true;
    submit.textContent = "Signing in…";
    void handlers
      .onSubmit(email, password)
      .then((submitError) => {
        if (submitError !== null) {
          errorBox.hidden = false;
          errorBox.textContent = submitError;
          emailInput.disabled = false;
          passwordInput.disabled = false;
          submit.disabled = false;
          submit.textContent = "Sign in";
          passwordInput.value = "";
          passwordInput.focus();
        }
      })
      .catch(() => {
        errorBox.hidden = false;
        errorBox.textContent = "Sign-in failed. Check your connection and try again.";
        emailInput.disabled = false;
        passwordInput.disabled = false;
        submit.disabled = false;
        submit.textContent = "Sign in";
        passwordInput.value = "";
      });
  });

  section.append(form);
  return section;
}

export function unauthorizedView(
  user: SessionUserRef,
  reason: "no-membership" | "probe-error",
  error: string | null,
  handlers: { onSignOut(): void; onRetry(): void },
): HTMLElement {
  const section = element("section", "view");
  section.append(element("h1", "view-heading", "No workspace access"));
  const intro =
    reason === "no-membership"
      ? "This account is signed in, but it has not been granted access to any workspace."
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
      "Ask an administrator to grant this account membership in a workspace, then retry or sign in with a different account.",
    ),
  );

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

export function configMissingView(): HTMLElement {
  return placeholderView("Not configured", [
    "This app needs its public Supabase configuration before sign-in is available.",
    "Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY (see README.md), then reload.",
  ]);
}

export function initializingView(): HTMLElement {
  return placeholderView("Opening…", ["Checking your session."]);
}

