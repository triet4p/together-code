import { readPublicConfig } from "./config";
import { ROUTES, routeFromHash } from "./router";
import { overviewView, settingsView } from "./views";
import "./styles.css";

const viewRootElement = document.querySelector<HTMLElement>("#view");
if (viewRootElement === null) {
  throw new Error("Missing #view mount point in index.html.");
}
const viewRoot: HTMLElement = viewRootElement;

const config = readPublicConfig();

function render(): void {
  const route = routeFromHash(window.location.hash);
  viewRoot.replaceChildren(route === "settings" ? settingsView(config) : overviewView());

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

window.addEventListener("hashchange", render);
render();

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
