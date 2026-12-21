import type { PublicConfig } from "./config";
import type { SessionUserRef, WorkspaceRef } from "./session";
import {
  orderedStateCounts,
  type BoardLoadState,
  type BoardTaskView,
  type BoardView,
  type DependencyRef,
  type EventRow,
} from "./board";
import {
  deriveAgentHealth,
  formatRelativeAge,
  parseHeartbeatMs,
  workspacePickerLabel,
  type AgentHealthRow,
  type AgentsLoadState,
} from "./workspaces";
import {
  MAX_ANSWER_CHARS,
  deadlineInfo,
  isQuestionExpired,
  type QuestionRow,
  type QuestionSubmitState,
  type QuestionsLoadState,
} from "./questions";
import type {
  InboxComposeState,
  InboxLoadState,
  InboxRow,
} from "./inbox";
import { inboxSectionView } from "./inbox-view";
import { overviewPushCard } from "./push-view";
import type { PushSnapshot } from "./push";
import {
  connectionStatusCopy,
  type RealtimeSnapshot,
} from "./realtime";

export type { RealtimeSnapshot } from "./realtime";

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
  onEnablePush?: () => void;
  onDisablePush?: () => void;
  onRetryAgents(): void;
  onRefreshBoard(): void;
  onRefreshQuestions(): void;
  onQuestionDraftChange(questionId: number, draft: string): void;
  onSubmitQuestion(questionId: number, answer: string): void;
  onInboxDraftChange(draft: string): void;
  onSubmitInbox(message: string): void;
  onRetryInbox(): void;
  onNewInboxMessage(): void;
  onRefreshInbox(): void;
  onRefreshRealtime(): void;
}

export interface OverviewModel {
  workspaces: readonly WorkspaceRef[];
  selection: WorkspaceRef | null;
  agents: readonly AgentHealthRow[];
  agentsState: AgentsLoadState;
  agentsError: string | null;
  board: BoardView | null;
  boardState: BoardLoadState;
  boardError: string | null;
  questions: readonly QuestionRow[];
  questionSubmitById: Readonly<Record<number, QuestionSubmitState>>;
  questionsState: QuestionsLoadState;
  questionsError: string | null;
  nowMs: number;
  inboxSent: readonly InboxRow[];
  inboxCompose: InboxComposeState;
  inboxState: InboxLoadState;
  inboxError: string | null;
  realtime: RealtimeSnapshot;
  push?: PushSnapshot | null;
}

function timeElement(className: string, iso: string | null): HTMLSpanElement {
  const time = element("time", className, iso ?? "—");
  if (iso !== null) {
    time.dateTime = iso;
    time.title = iso;
  }
  return time;
}

function timestampLine(label: string, iso: string | null): HTMLSpanElement {
  const line = element("span", "task-timestamps");
  line.append(element("span", "", `${label} `));
  line.append(timeElement("", iso));
  return line;
}

function dependencyRefsText(refs: readonly DependencyRef[]): string {
  return refs
    .map((ref) =>
      ref.dangling ? `missing task #${ref.taskId}` : (ref.title ?? `task #${ref.taskId}`),
    )
    .join(", ");
}

function dependencyLine(label: string, refs: readonly DependencyRef[]): HTMLSpanElement {
  const line = element("span", "task-dependency-line");
  line.append(element("strong", "", `${label}:`));
  line.append(document.createTextNode(` ${dependencyRefsText(refs)}`));
  return line;
}

function taskRowView(taskView: BoardTaskView): HTMLElement {
  const { task } = taskView;
  const row = element("li", "task-row");
  row.dataset.taskId = String(task.id);
  row.dataset.state = task.state;

  const head = element("div", "task-head");
  head.append(element("span", "task-title", task.title));
  const stateBadge = element("span", `task-state task-state-${task.state.replace(/[^a-z_]/g, "-")}`, task.state);
  stateBadge.dataset.state = task.state;
  head.append(stateBadge);
  if (task.assigneeAgentId !== null) {
    head.append(element("span", "task-assignee", `Assigned to ${task.assigneeAgentId}`));
  } else {
    head.append(element("span", "task-assignee task-assignee-none", "Unassigned"));
  }
  row.append(head);

  if (task.state === "blocked") {
    const blocked = element("div", "task-blocked");
    blocked.append(element("span", "task-blocked-label", "Blocked"));
    const reason = element("span", "task-blocked-reason", `Reason: ${task.blockedReason ?? "(not recorded)"}`);
    const next = element("span", "task-blocked-next", `Next action: ${task.blockedNextAction ?? "(not recorded)"}`);
    blocked.append(reason, next);
    row.append(blocked);
  }

  if (taskView.dependsOn.length > 0) {
    row.append(dependencyLine("Depends on", taskView.dependsOn));
  }
  if (taskView.blockedBy.length > 0) {
    row.append(dependencyLine("Blocked by", taskView.blockedBy));
  }

  for (const ref of taskView.evidenceRefs) {
    const line = element("span", "task-evidence-ref");
    line.append(element("strong", "", `${ref.label}:`));
    line.append(document.createTextNode(` ${ref.value}`));
    row.append(line);
  }

  const meta = element("div", "task-meta");
  meta.append(timestampLine("Created", task.createdAt));
  meta.append(timestampLine("Updated", task.updatedAt));
  row.append(meta);
  return row;
}

function taskListView(tasks: readonly BoardTaskView[]): HTMLElement {
  const list = element("ul", "task-list");
  for (const taskView of tasks) {
    list.append(taskRowView(taskView));
  }
  return list;
}

function countsText(counts: Readonly<Record<string, number>>): string {
  return orderedStateCounts(counts)
    .map(([state, count]) => `${state} ${count}`)
    .join(" · ");
}

function eventRowView(event: EventRow): HTMLElement {
  const row = element("li", "event-row");
  row.dataset.kind = event.kind;
  row.dataset.eventId = event.eventId;
  row.append(element("span", "event-kind", event.kind));
  if (event.eventId !== "") {
    row.append(element("span", "event-id", event.eventId));
  }
  row.append(timeElement("event-time", event.createdAt));
  // Events have no actor/subject columns; whatever a writer recorded lives
  // in payload, rendered here as bounded plain text.
  const payloadText = JSON.stringify(event.payload);
  row.append(
    element(
      "span",
      "event-payload",
      payloadText.length > 240 ? `${payloadText.slice(0, 240)}…` : payloadText,
    ),
  );
  return row;
}

function boardSectionView(model: OverviewModel, handlers: OverviewHandlers): HTMLElement {
  const section = element("div", "board-section");
  section.append(element("h2", "view-subheading", "Progress"));

  if (model.boardState === "loading") {
    section.append(element("p", "view-text board-loading", "Loading progress…"));
    return section;
  }
  if (model.boardState === "error") {
    const alert = element("p", "auth-error board-error", `Could not load progress: ${model.boardError ?? "unknown error"}`);
    alert.setAttribute("role", "alert");
    section.append(alert);
    const retry = element("button", "auth-button auth-button-secondary board-retry", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => {
      handlers.onRefreshBoard();
    });
    section.append(retry);
    return section;
  }

  const board = model.board;
  if (board === null) {
    return section;
  }

  const refresh = element("button", "auth-button auth-button-secondary board-refresh", "Refresh");
  refresh.type = "button";
  refresh.addEventListener("click", () => {
    handlers.onRefreshBoard();
  });
  section.append(refresh);

  const counts = element("p", "board-counts");
  counts.append(element("span", "board-total", `${board.totalTasks} task${board.totalTasks === 1 ? "" : "s"}`));
  for (const [state, count] of orderedStateCounts(board.countsByState)) {
    const chip = element("span", `state-count state-count-${state.replace(/[^a-z_]/g, "-")}`, `${state} ${count}`);
    chip.dataset.state = state;
    counts.append(chip);
  }
  section.append(counts);

  if (board.plans.length === 0 && board.noPlanTasks.length === 0) {
    section.append(
      element("p", "view-text board-empty", "No plans yet. Plans and tasks for this workspace will appear here."),
    );
  }

  for (const group of board.plans) {
    const planSection = element("section", "plan-group");
    planSection.dataset.planId = String(group.plan.id);
    planSection.dataset.planStatus = group.plan.status;
    const heading = element("h3", "plan-heading", group.plan.title);
    planSection.append(heading);
    const statusLine = element("div", "plan-meta");
    const archivedBadge = element(
      "span",
      `plan-status plan-status-${group.plan.status.replace(/[^a-z_]/g, "-")}`,
      group.plan.status,
    );
    archivedBadge.dataset.planStatus = group.plan.status;
    statusLine.append(archivedBadge);
    const planCounts = countsText(group.countsByState);
    if (planCounts !== "") {
      statusLine.append(element("span", "plan-counts", planCounts));
    }
    statusLine.append(timestampLine("Updated", group.plan.updatedAt));
    planSection.append(statusLine);
    if (group.tasks.length === 0) {
      planSection.append(element("p", "view-text plan-empty", "No tasks in this plan yet."));
    } else {
      planSection.append(taskListView(group.tasks));
    }
    section.append(planSection);
  }

  if (board.noPlanTasks.length > 0) {
    const bucket = element("section", "plan-group no-plan-group");
    bucket.append(element("h3", "plan-heading", "No plan"));
    bucket.append(
      element("p", "view-text no-plan-note", "These tasks name no plan in this workspace."),
    );
    bucket.append(taskListView(board.noPlanTasks));
    section.append(bucket);
  }

  section.append(element("h3", "view-subheading", "Recent activity"));
  if (board.events.length === 0) {
    section.append(element("p", "view-text events-empty", "No recent activity."));
  } else {
    const list = element("ul", "event-list");
    for (const event of board.events) {
      list.append(eventRowView(event));
    }
    section.append(list);
  }
  return section;
}

function answerCountText(raw: string): string {
  return `${raw.trim().length} / ${MAX_ANSWER_CHARS} characters`;
}

function questionRowView(
  model: OverviewModel,
  handlers: OverviewHandlers,
  question: QuestionRow,
): HTMLElement {
  const submitState: QuestionSubmitState | undefined = model.questionSubmitById[question.id];
  const outcomeKind = submitState?.outcomeKind ?? "none";
  const expired = outcomeKind === "none" && isQuestionExpired(question, model.nowMs);
  const deadline = deadlineInfo(question, model.nowMs);

  const row = element("li", "question-row");
  row.dataset.questionId = String(question.id);
  // Once an outcome is recorded the row is answered, even though the
  // fetched list row still carries its stale `pending` status.
  row.dataset.status = outcomeKind === "none" ? question.status : "answered";
  row.dataset.expired = expired ? "true" : "false";

  // Prompt text is always rendered as text content, never markup.
  row.append(element("p", "question-prompt", question.prompt));

  const meta = element("div", "question-meta");
  meta.append(element("span", "question-asking", `Asked by ${question.askingAgentId ?? "—"}`));
  meta.append(element("span", "question-session", `Session ${question.sessionId ?? "—"}`));
  const created = element("span", "question-created");
  created.append(element("span", "", "Created "));
  created.append(timeElement("", question.createdAt));
  meta.append(created);
  const badgeClass = expired
    ? "question-deadline question-deadline-expired"
    : "question-deadline";
  const badgeText =
    outcomeKind !== "none"
      ? "Answered"
      : expired
        ? "Expired"
        : question.status === "pending"
          ? "Pending"
          : question.status;
  const badge = element("span", badgeClass, badgeText);
  badge.dataset.deadline = deadline.label;
  meta.append(badge);
  meta.append(element("span", "question-deadline-label", deadline.label));
  row.append(meta);

  if (outcomeKind === "answered-mine") {
    const outcome = element("div", "question-outcome question-outcome-mine");
    outcome.append(element("p", "view-text question-outcome-label", "Your answer was recorded."));
    outcome.append(element("p", "question-outcome-answer", submitState?.outcomeAnswer ?? ""));
    row.append(outcome);
    return row;
  }
  if (outcomeKind === "answered-conflict") {
    const outcome = element("div", "question-outcome question-outcome-conflict");
    outcome.append(element("p", "view-text question-outcome-label", "Already answered."));
    outcome.append(
      element("p", "view-text question-outcome-note", "This question already has a recorded answer; yours was not saved."),
    );
    outcome.append(element("p", "question-outcome-answer", submitState?.outcomeAnswer ?? ""));
    row.append(outcome);
    return row;
  }

  if (expired) {
    row.append(
      element(
        "p",
        "view-text question-expired-note",
        "This question has expired and can no longer be answered.",
      ),
    );
    return row;
  }

  const submitting = submitState?.submitting ?? false;
  const form = element("form", "question-answer-form");
  const label = element("label", "question-answer-label", "Your answer");
  const inputId = `question-answer-${question.id}`;
  label.htmlFor = inputId;
  const countId = `question-count-${question.id}`;
  const textarea = element("textarea", "question-answer-input auth-input");
  textarea.id = inputId;
  textarea.dataset.questionId = String(question.id);
  textarea.rows = 4;
  textarea.value = submitState?.draft ?? "";
  textarea.disabled = submitting;
  textarea.setAttribute("aria-describedby", countId);
  const count = element("span", "question-count", answerCountText(textarea.value));
  count.id = countId;
  textarea.addEventListener("input", () => {
    handlers.onQuestionDraftChange(question.id, textarea.value);
    count.textContent = answerCountText(textarea.value);
  });
  const submitBlocked = !model.realtime.canSubmit;
  const submitButton = element(
    "button",
    "auth-button question-submit",
    submitting ? "Sending…" : "Send answer",
  );
  submitButton.type = "submit";
  submitButton.disabled = submitting || submitBlocked;
  form.append(label, textarea, count, submitButton);
  if (submitBlocked && !submitting) {
    const blockedCopy = connectionStatusCopy(model.realtime).blockedReason;
    if (blockedCopy !== null) {
      form.append(element("p", "submit-blocked-reason question-blocked", blockedCopy));
    }
  }
  if (submitState?.error != null && submitState.error !== "") {
    const alert = element("p", "auth-error question-error", submitState.error);
    alert.setAttribute("role", "alert");
    form.append(alert);
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (submitting || !model.realtime.canSubmit) {
      return;
    }
    handlers.onSubmitQuestion(question.id, textarea.value);
  });
  row.append(form);
  return row;
}

function questionsSectionView(model: OverviewModel, handlers: OverviewHandlers): HTMLElement {
  const section = element("div", "questions-section");
  section.id = "questions";
  section.append(element("h2", "view-subheading", "Pending questions"));

  if (model.questionsState === "loading") {
    section.append(element("p", "view-text questions-loading", "Loading questions…"));
    return section;
  }
  if (model.questionsState === "error") {
    const alert = element(
      "p",
      "auth-error questions-error",
      `Could not load questions: ${model.questionsError ?? "unknown error"}`,
    );
    alert.setAttribute("role", "alert");
    section.append(alert);
    const retry = element("button", "auth-button auth-button-secondary questions-retry", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => {
      handlers.onRefreshQuestions();
    });
    section.append(retry);
    return section;
  }

  const refresh = element("button", "auth-button auth-button-secondary questions-refresh", "Refresh");
  refresh.type = "button";
  refresh.addEventListener("click", () => {
    handlers.onRefreshQuestions();
  });
  section.append(refresh);

  if (model.questions.length === 0) {
    section.append(element("p", "view-text questions-empty", "No pending questions."));
    return section;
  }

  const list = element("ul", "question-list");
  for (const question of model.questions) {
    list.append(questionRowView(model, handlers, question));
  }
  section.append(list);
  return section;
}

function connectionStatusView(model: OverviewModel, handlers: OverviewHandlers): HTMLElement {
  const copy = connectionStatusCopy(model.realtime);
  const section = element("div", "connection-status");
  section.dataset.status = model.realtime.status;
  section.dataset.channelState = model.realtime.channelState;
  section.dataset.linkOnline = model.realtime.linkOnline ? "true" : "false";
  const label = element("span", "connection-status-label", copy.label);
  label.dataset.status = model.realtime.status;
  section.append(label);
  if (copy.detail !== "") {
    section.append(element("span", "connection-status-detail", copy.detail));
  }
  const refresh = element("button", "auth-button auth-button-secondary connection-refresh", "Refresh");
  refresh.type = "button";
  refresh.addEventListener("click", () => {
    handlers.onRefreshRealtime();
  });
  section.append(refresh);
  return section;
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
  const pushCard = overviewPushCard(model.push, selection, model.workspaces, handlers);
  if (pushCard !== null) {
    view.append(pushCard);
  }
  view.append(connectionStatusView(model, handlers));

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
  view.append(questionsSectionView(model, handlers));
  view.append(inboxSectionView(model, handlers));
  view.append(boardSectionView(model, handlers));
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

