import { readPublicConfig } from "./config";
import { ROUTES, routeFromHash } from "./router";
import { createSessionManager, type SessionSnapshot } from "./session";
import { createBrowserClient } from "./supabase-client";
import {
  configMissingView,
  initializingView,
  overviewView,
  settingsView,
  signInView,
  unauthorizedView,
} from "./views";
import "./styles.css";

const viewRootElement = document.querySelector<HTMLElement>("#view");
if (viewRootElement === null) {
  throw new Error("Missing #view mount point in index.html.");
}
const viewRoot: HTMLElement = viewRootElement;

const authAreaElement = document.querySelector<HTMLElement>("#auth-area");
if (authAreaElement === null) {
  throw new Error("Missing #auth-area mount point in index.html.");
}
const authArea: HTMLElement = authAreaElement;

const config = readPublicConfig();
const manager = createSessionManager(createBrowserClient(config));

function renderAuthArea(snapshot: SessionSnapshot): void {
  authArea.replaceChildren();
  const state = snapshot.state;
  if (state.kind === "signed-in" || state.kind === "unauthorized") {
    const label = document.createElement("span");
    label.className = "auth-email";
    label.textContent = state.user.email ?? state.user.id;
    const button = document.createElement("button");
    button.className = "signout-button";
    button.type = "button";
    button.textContent = "Sign out";
    button.addEventListener("click", () => {
      void manager.signOut();
    });
    authArea.append(label, button);
    return;
  }
  const label = document.createElement("span");
  label.className = "auth-email";
  label.textContent =
    state.kind === "initializing"
      ? "Checking session…"
      : state.kind === "config-missing"
        ? "Not configured"
        : "Signed out";
  authArea.append(label);
}

function render(): void {
  const snapshot = manager.getSnapshot();
  const state = snapshot.state;
  renderAuthArea(snapshot);

  // Protected placeholder content renders only in the signed-in state.
  // Every other state shows its own terminal view; no placeholder data is
  // ever shown to a signed-out, unauthorized, or unconfigured visitor.
  if (state.kind === "config-missing") {
    viewRoot.replaceChildren(configMissingView());
  } else if (state.kind === "initializing") {
    viewRoot.replaceChildren(initializingView());
  } else if (state.kind === "signed-out") {
    viewRoot.replaceChildren(
      signInView(state.error, {
        onSubmit: async (email, password) => {
          const result = await manager.signIn(email, password);
          return result.error;
        },
      }),
    );
  } else if (state.kind === "unauthorized") {
    viewRoot.replaceChildren(
      unauthorizedView(state.user, state.reason, state.error, {
        onSignOut: () => {
          void manager.signOut();
        },
        onRetry: () => {
          void manager.retryProbe();
        },
      }),
    );
  } else {
    const route = routeFromHash(window.location.hash);
    viewRoot.replaceChildren(
      route === "settings"
        ? settingsView(config, state.user, state.workspaces)
        : overviewView(state.workspaces),
    );
  }

  const route = routeFromHash(window.location.hash);
  const active = ROUTES.find((candidate) => candidate.name === route);
  document.title = active === undefined ? "Together-code" : `${active.title} · Together-code`;

  for (const link of document.querySelectorAll<HTMLAnchorElement>(".nav-link")) {
    const isActive = link.dataset.route === route;
    link.classList.toggle("is-active", isActive);
    if (isActive) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  }
}

manager.subscribe(render);
window.addEventListener("hashchange", render);
render();
void manager.init();

// Production-only registration: the worker caches versioned shell assets, which
// would fight the dev server's live modules. Registration failure (unsupported
// browser, non-secure origin, blocked worker) must never break the shell.
function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) {
    return;
  }
  window.addEventListener("load", () => {
    const workerUrl = `${import.meta.env.BASE_URL}sw.js`;
    navigator.serviceWorker.register(workerUrl, { scope: import.meta.env.BASE_URL }).catch(() => {
      // Non-fatal by design: the shell renders and navigates without a worker.
    });
  });
}

registerServiceWorker();
