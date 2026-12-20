import {
  INBOX_LIMIT,
  MAX_MESSAGE_CHARS,
  QUEUED_COPY,
  inboxStatusLabel,
  type InboxRow,
} from "./inbox";
import type { OverviewHandlers, OverviewModel } from "./views";
import { connectionStatusCopy } from "./realtime";

function element<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tagName);
  if (className !== "") {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function timeElement(className: string, iso: string | null): HTMLSpanElement {
  const time = element("time", className, iso ?? "—");
  if (iso !== null) {
    time.dateTime = iso;
    time.title = iso;
  }
  return time;
}

function messageCountText(raw: string): string {
  return `${raw.trim().length} / ${MAX_MESSAGE_CHARS} characters`;
}

function inboxStatusChip(row: InboxRow): HTMLSpanElement {
  const chip = element(
    "span",
    `inbox-status inbox-status-${row.status.replace(/[^a-z_]/g, "-")}`,
    inboxStatusLabel(row.status),
  );
  chip.dataset.status = row.status;
  return chip;
}

function inboxTimestamps(row: InboxRow): HTMLSpanElement {
  const line = element("span", "inbox-timestamps");
  line.append(element("span", "", "Sent "));
  line.append(timeElement("", row.createdAt));
  if (row.updatedAt !== null && row.updatedAt !== row.createdAt) {
    line.append(element("span", "", " · Updated "));
    line.append(timeElement("", row.updatedAt));
  }
  return line;
}

function inboxComposeView(model: OverviewModel, handlers: OverviewHandlers): HTMLElement {
  const compose = model.inboxCompose;
  const section = element("div", "inbox-compose-section");
  section.append(element("h2", "view-subheading", "Send a message"));

  // Queued and conflict outcomes replace the form: the action is
  // decided, and the confirmed/stored row — not the draft — is shown.
  if (compose.status === "queued" && compose.confirmed !== null) {
    const panel = element("div", "inbox-outcome inbox-queued");
    panel.dataset.inboxId = String(compose.confirmed.id);
    panel.dataset.status = compose.confirmed.status;
    const head = element("p", "inbox-outcome-head");
    head.append(element("strong", "", "Queued"), document.createTextNode(" "));
    head.append(inboxStatusChip(compose.confirmed));
    panel.append(head);
    panel.append(element("p", "view-text inbox-outcome-message", compose.confirmed.message));
    panel.append(inboxTimestamps(compose.confirmed));
    panel.append(element("p", "view-text inbox-queued-copy", QUEUED_COPY));
    const fresh = element("button", "auth-button auth-button-secondary inbox-new-message", "New message");
    fresh.type = "button";
    fresh.addEventListener("click", () => {
      handlers.onNewInboxMessage();
    });
    panel.append(fresh);
    section.append(panel);
    return section;
  }

  if (compose.status === "conflict" && compose.conflict !== null) {
    const panel = element("div", "inbox-outcome inbox-conflict");
    panel.dataset.inboxId = String(compose.conflict.id);
    const alert = element(
      "p",
      "auth-error inbox-conflict-message",
      "This send key was already used for a different message, so nothing was overwritten. Your draft is kept below, read-only.",
    );
    alert.setAttribute("role", "alert");
    panel.append(alert);
    panel.append(element("p", "view-text inbox-conflict-label", "Stored message:"));
    panel.append(element("p", "inbox-outcome-message", compose.conflict.message));
    panel.append(element("p", "view-text inbox-conflict-label", "Your message:"));
    const draftView = element("textarea", "auth-input inbox-compose-input inbox-readonly-input");
    draftView.id = "inbox-message";
    draftView.rows = 4;
    draftView.value = compose.lockedMessage ?? compose.draft;
    draftView.readOnly = true;
    draftView.setAttribute("aria-label", "Your message");
    panel.append(draftView);
    panel.append(element("p", "view-text inbox-queued-copy", QUEUED_COPY));
    const fresh = element("button", "auth-button auth-button-secondary inbox-new-message", "New message");
    fresh.type = "button";
    fresh.addEventListener("click", () => {
      handlers.onNewInboxMessage();
    });
    panel.append(fresh);
    section.append(panel);
    return section;
  }

  const sending = compose.status === "sending";
  const uncertain = compose.status === "uncertain";
  const form = element("form", "inbox-compose-form");
  const label = element("label", "inbox-compose-label", "Message to your agent");
  const inputId = "inbox-message";
  label.htmlFor = inputId;
  const countId = "inbox-count";
  const textarea = element("textarea", "inbox-compose-input auth-input");
  textarea.id = inputId;
  textarea.rows = 4;
  textarea.value = compose.draft;
  textarea.disabled = sending;
  textarea.readOnly = uncertain;
  textarea.setAttribute("aria-describedby", countId);
  const count = element("span", "inbox-count", messageCountText(textarea.value));
  count.id = countId;
  textarea.addEventListener("input", () => {
    handlers.onInboxDraftChange(textarea.value);
    count.textContent = messageCountText(textarea.value);
  });
  form.append(label, textarea, count);

  const submitBlocked = !model.realtime.canSubmit;
  if (uncertain) {
    const alert = element("p", "auth-error inbox-error", compose.error ?? "Your message could not be confirmed. Please try again.");
    alert.setAttribute("role", "alert");
    form.append(alert);
    const retry = element("button", "auth-button inbox-retry", "Retry");
    retry.type = "button";
    retry.disabled = submitBlocked;
    retry.addEventListener("click", () => {
      if (submitBlocked) {
        return;
      }
      handlers.onRetryInbox();
    });
    form.append(retry);
  } else {
    const submitButton = element(
      "button",
      "auth-button inbox-submit",
      sending ? "Sending…" : "Send",
    );
    submitButton.type = "submit";
    submitButton.disabled = sending || submitBlocked;
    form.append(submitButton);
    if (compose.error !== null && compose.error !== "") {
      const alert = element("p", "auth-error inbox-error", compose.error);
      alert.setAttribute("role", "alert");
      form.append(alert);
    }
  }
  if (submitBlocked && !sending) {
    const blockedCopy = connectionStatusCopy(model.realtime).blockedReason;
    if (blockedCopy !== null) {
      form.append(element("p", "submit-blocked-reason inbox-blocked", blockedCopy));
    }
  }
  form.append(element("p", "view-text inbox-queued-copy", QUEUED_COPY));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (sending || uncertain || !model.realtime.canSubmit) {
      return;
    }
    handlers.onSubmitInbox(textarea.value);
  });
  section.append(form);
  return section;
}

function inboxSentRowView(row: InboxRow): HTMLElement {
  const item = element("li", "inbox-row");
  item.dataset.inboxId = String(row.id);
  item.dataset.status = row.status;
  item.append(element("p", "inbox-message-text", row.message));
  const meta = element("div", "inbox-meta");
  meta.append(inboxStatusChip(row));
  meta.append(inboxTimestamps(row));
  item.append(meta);
  return item;
}

function inboxSentSectionView(model: OverviewModel, handlers: OverviewHandlers): HTMLElement {
  const section = element("div", "inbox-sent-section");
  section.append(element("h2", "view-subheading", "Sent messages"));

  if (model.inboxState === "loading") {
    section.append(element("p", "view-text inbox-loading", "Loading sent messages…"));
    return section;
  }
  if (model.inboxState === "error") {
    const alert = element(
      "p",
      "auth-error inbox-error",
      `Could not load sent messages: ${model.inboxError ?? "unknown error"}`,
    );
    alert.setAttribute("role", "alert");
    section.append(alert);
    const retry = element("button", "auth-button auth-button-secondary inbox-retry-list", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => {
      handlers.onRefreshInbox();
    });
    section.append(retry);
    return section;
  }

  const refresh = element("button", "auth-button auth-button-secondary inbox-refresh", "Refresh");
  refresh.type = "button";
  refresh.addEventListener("click", () => {
    handlers.onRefreshInbox();
  });
  section.append(refresh);

  if (model.inboxSent.length === 0) {
    section.append(element("p", "view-text inbox-empty", "No messages sent yet."));
    return section;
  }

  const list = element("ul", "inbox-list");
  list.dataset.limit = String(INBOX_LIMIT);
  for (const row of model.inboxSent) {
    list.append(inboxSentRowView(row));
  }
  section.append(list);
  return section;
}

export function inboxSectionView(model: OverviewModel, handlers: OverviewHandlers): HTMLElement {
  const section = element("div", "inbox-section");
  section.append(inboxComposeView(model, handlers));
  section.append(inboxSentSectionView(model, handlers));
  return section;
}
