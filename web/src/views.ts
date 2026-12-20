import type { PublicConfig } from "./config";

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

function placeholderView(
  heading: string,
  paragraphs: readonly string[],
): HTMLElement {
  const section = element("section", "view");
  section.append(element("h1", "view-heading", heading));
  for (const text of paragraphs) {
    section.append(element("p", "view-text", text));
  }
  return section;
}

export function overviewView(): HTMLElement {
  const view = placeholderView("Overview", [
    "This is the installable app shell. It proves navigation, responsive layout, and the web app manifest — nothing more.",
    "There is no sign-in, workspace, agent, or task data here yet, and nothing on this page pretends otherwise. Live progress arrives in later steps.",
  ]);

  const list = element("ul", "view-list");
  for (const item of [
    "Use the navigation above to move between this placeholder and Settings.",
    "On a phone-width screen the layout collapses to a single column with full-width touch targets.",
    "In a production build the service worker caches only this shell, so a reload without a connection still opens this page.",
  ]) {
    list.append(element("li", "", item));
  }
  view.append(list);
  return view;
}

export function settingsView(config: PublicConfig): HTMLElement {
  const view = placeholderView("Settings", [
    "Settings is an inert placeholder in the shell. There are no preferences to save and no account to configure yet.",
  ]);

  const facts = element("dl", "fact-list");
  const rows: readonly (readonly [string, string])[] = [
    ["Public project URL configured", config.supabaseUrlConfigured ? "Yes" : "No"],
    ["Sign-in", "Not available in the shell"],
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
      "Local public configuration comes from a `.env.local` file copied from `.env.example`. The shell renders the same with no file present.",
    ),
  );
  return view;
}
