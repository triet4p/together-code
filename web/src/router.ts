export type RouteName = "overview" | "settings";

export interface Route {
  name: RouteName;
  title: string;
}

// Hash routing keeps the shell navigable on any static host with no rewrite
// rules. The hash never reaches the server or the service worker.
export const ROUTES: readonly Route[] = [
  { name: "overview", title: "Overview" },
  { name: "settings", title: "Settings" },
];

export function routeFromHash(hash: string): RouteName {
  return hash === "#/settings" ? "settings" : "overview";
}

/**
 * Push notifications deep-link to `/#questions`: still the Overview
 * route, but the app scrolls its pending-questions section into view.
 */
export const QUESTIONS_HASH = "#questions";

export function isQuestionsHash(hash: string): boolean {
  return hash === QUESTIONS_HASH;
}
