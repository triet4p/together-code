// Shell service worker plus Web Push notification display.
//
// Push handling has no network dependency: the payload arrives with the
// push event and is shown as-is (generic count text; never question
// content). A tap focuses an existing app window or opens one, always
// same-origin.
//
// Shell-only service worker.
//
// Cache scope is deliberately narrow: the app HTML shell, the web app
// manifest, the favicon, the icons, and Vite's hashed build assets under
// /assets/. Everything else — cross-origin requests, non-GET requests, and
// any future API or authenticated traffic — is left to the network and is
// never written to Cache Storage.
//
// Bump SHELL_CACHE when shell assets change in a way that must not be served
// stale; old caches are deleted on activate. Hashed /assets/ filenames change
// on every rebuild, and navigations are network-first, so updates are picked
// up without waiting for cache expiry.
const SHELL_CACHE = "together-code-shell-v2";
const SHELL_INDEX = "/index.html";

const PRECACHE_URLS = [
  "/",
  SHELL_INDEX,
  "/manifest.webmanifest",
  "/favicon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name !== SHELL_CACHE)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isShellAsset(url) {
  return (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/favicon.svg"
  );
}

function safeNotificationTarget(url) {
  if (typeof url !== "string" || url.length === 0 || url.includes("\\")) {
    return "/#questions";
  }
  try {
    const parsed = new URL(url, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return "/#questions";
    }
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return "/#questions";
  }
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    try {
      payload = JSON.parse(event.data ? event.data.text() : "{}");
    } catch {
      payload = {};
    }
  }
  const title = typeof payload.title === "string" && payload.title.length > 0 ? payload.title : "Together-code";
  const body = typeof payload.body === "string" && payload.body.length > 0 ? payload.body : "A question is waiting.";
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      data: { url: safeNotificationTarget(payload.url) },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = safeNotificationTarget(event.notification.data?.url);
  const targetUrl = new URL(target, self.location.origin).href;
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if (new URL(client.url).origin === self.location.origin) {
            return client.focus().then((focused) => focused.navigate(targetUrl)).catch(() => undefined);
          }
        }
        return self.clients.openWindow(targetUrl);
      })
      .catch(() => self.clients.openWindow(targetUrl)),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  if (request.mode === "navigate") {
    // Network-first: a fresh shell HTML is picked up immediately when online;
    // the cached shell is the offline fallback for this single-page shell.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(SHELL_CACHE).then((cache) => cache.put(SHELL_INDEX, copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(SHELL_INDEX, { ignoreSearch: true });
          if (cached !== undefined) {
            return cached;
          }
          throw new Error("Shell is not cached and the network is unavailable.");
        }),
    );
    return;
  }

  if (isShellAsset(url)) {
    // Cache-first for versioned/hashed static shell assets only.
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then(async (cached) => {
        if (cached !== undefined) {
          return cached;
        }
        const response = await fetch(request);
        if (response.ok) {
          const copy = response.clone();
          void caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      }),
    );
  }
  // Any other same-origin GET is not handled here: the browser falls through
  // to the network and nothing is stored.
});
