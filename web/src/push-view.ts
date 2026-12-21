// Push opt-in card for the Overview, shown only after sign-in and
// workspace selection (the Overview itself, rendered only in the
// signed-in state). Hidden entirely when push is unconfigured; every
// other state is described honestly, and the in-app pending view always
// remains the fallback when push is denied or unsupported.

import type { PushSnapshot } from "./push";
import type { WorkspaceRef } from "./session";
import { workspacePickerLabel } from "./workspaces";

export interface PushCardHandlers {
  onEnablePush(): void;
  onDisablePush(): void;
}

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

export function overviewPushCard(
  push: PushSnapshot | null | undefined,
  selection: WorkspaceRef,
  workspaces: readonly WorkspaceRef[],
  handlers: { onEnablePush?: () => void; onDisablePush?: () => void },
): HTMLElement | null {
  if (push === null || push === undefined) {
    return null;
  }
  return pushCardView(
    push,
    { id: selection.id, label: workspacePickerLabel(selection, workspaces) },
    {
      onEnablePush: () => handlers.onEnablePush?.(),
      onDisablePush: () => handlers.onDisablePush?.(),
    },
  );
}

export function pushCardView(
  push: PushSnapshot,
  selection: { id: string; label: string },
  handlers: PushCardHandlers,
): HTMLElement | null {
  if (push.kind === "unconfigured") {
    return null;
  }

  const card = element("section", "push-card");
  card.append(element("h2", "view-subheading", "Notifications on this device"));

  if (push.kind === "unsupported") {
    card.append(
      element(
        "p",
        "view-text push-card-text",
        "This browser does not support Web Push. Pending questions still appear here whenever you open the app.",
      ),
    );
    return card;
  }

  if (push.kind === "denied") {
    card.append(
      element(
        "p",
        "view-text push-card-text",
        "Notifications are blocked for this browser. You can allow them in the browser's site settings; until then, pending questions appear here whenever you open the app.",
      ),
    );
    return card;
  }

  const subscribedHere = push.kind === "subscribed" && push.boundWorkspaceId === selection.id;
  const subscribedElsewhere =
    push.kind === "subscribed" && push.boundWorkspaceId !== null && push.boundWorkspaceId !== selection.id;

  if (subscribedHere) {
    card.append(
      element(
        "p",
        "view-text push-card-text",
        `On for ${selection.label}. This device receives a count-only notification when a question is pending there — never the question text.`,
      ),
      element(
        "p",
        "view-text push-card-text",
        `Push on this device is bound to ${selection.label}.`,
      ),
    );
    const disable = element("button", "auth-button auth-button-secondary push-disable-button", "Turn off notifications on this device");
    disable.type = "button";
    disable.disabled = push.busy;
    disable.addEventListener("click", () => {
      handlers.onDisablePush();
    });
    card.append(disable);
  } else if (subscribedElsewhere) {
    card.append(
      element(
        "p",
        "view-text push-card-text",
        `Push on this device is bound to another workspace. Enable it here to bind this device to ${selection.label} instead. Notifications show only a pending count, never question text.`,
      ),
    );
    const enable = element("button", "auth-button push-enable-button", "Enable notifications for this workspace");
    enable.type = "button";
    enable.disabled = push.busy;
    enable.addEventListener("click", () => {
      handlers.onEnablePush();
    });
    card.append(enable);
  } else {
    card.append(
      element(
        "p",
        "view-text push-card-text",
        `Get a notification on this device when a question is pending in ${selection.label}. The lock screen shows only a count — never the question text.`,
      ),
    );
    const enable = element("button", "auth-button push-enable-button", "Enable notifications");
    enable.type = "button";
    enable.disabled = push.busy;
    enable.addEventListener("click", () => {
      handlers.onEnablePush();
    });
    card.append(enable);
  }

  if (push.error !== null) {
    const alert = element("p", "auth-error push-card-error", push.error);
    alert.setAttribute("role", "alert");
    card.append(alert);
  }
  return card;
}
