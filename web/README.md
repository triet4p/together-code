# Together-code web (phone PWA shell)

TypeScript + Vite single-page app shell for the future phone app. This step is
**shell only**: an installable, navigable, responsive placeholder with a web
app manifest and a shell-only service worker. There is no sign-in, no
Supabase data access, and no simulated agents/tasks UI — the two views
(Overview, Settings) are inert placeholders that prove navigation.

## Prerequisites

- Node.js `>=22` (see `engines` in `package.json`) and its bundled npm.
- All commands below run from this `web/` directory.

## Setup

```bash
npm ci            # clean install from the committed lockfile
npm run typecheck # tsc --noEmit
npm run build     # typecheck, then vite build -> dist/
npm run dev       # Vite dev server (default http://localhost:5173)
npm run preview   # serve the production build (default http://localhost:4173)
```

## Configuration

Browser-visible configuration only, via Vite env vars. Copy `.env.example`
to `.env.local` and fill in public values:

```bash
cp .env.example .env.local
```

- `VITE_SUPABASE_URL` — public Supabase project URL.
- `VITE_SUPABASE_PUBLISHABLE_KEY` — public publishable (anon-equivalent) key
  placeholder; sign-in in a later step reads it.

The shell renders identically with no `.env.local` at all; with none set,
Settings reports "Public project URL configured: No". Never put a secret,
service-role key, daemon credential, or signing key in `.env.local` — Vite
embeds `VITE_*` values in the public bundle. `.env.local` is gitignored.

Routing is hash-based (`#/` Overview, `#/settings` Settings) so the shell
works on any static host with no rewrite rules; the hash never reaches the
server.

## Service worker and cache scope

`public/sw.js` is served from the site root in production builds and
registered by the app entry point (`src/main.ts`), only in production builds
and only on secure origins. Registration failure is non-fatal: the shell
renders and navigates without a worker.

Cache scope is intentionally narrow. The versioned cache
(`together-code-shell-v1`) may contain only:

- the HTML shell (`/` and `/index.html`),
- `/manifest.webmanifest` and `/favicon.svg`,
- the icons under `/icons/`,
- Vite's hashed build assets under `/assets/`.

Rules enforced in `sw.js`:

- **Cache-first** for those static shell assets.
- **Network-first** for navigations, falling back to the cached shell when
  the network is unavailable.
- **Never handled, never cached:** cross-origin requests, non-GET requests,
  and any other same-origin request (future API/auth traffic). No
  authenticated or API response is ever written to Cache Storage.

Updates: hashed asset names change per build and navigations are
network-first, so a new deploy is picked up on reload. Bump `SHELL_CACHE` in
`sw.js` when shell assets change in a way that must not be served stale; old
caches are deleted on activate. To reset a browser manually, unregister the
worker / clear site data for the origin in devtools.

## Running it on a phone: secure-origin options

A service worker and installability require a **secure origin** (HTTPS, or
`localhost` on the same device). Plain HTTP over the LAN IP is not a secure
origin on a phone — it cannot register a worker or install the app, and must
never be treated as install proof. The two supported options:

### Option A — hosted production build (install proof path)

1. `npm run build` and deploy `dist/` to any static HTTPS host, served from
   the domain root (the manifest and worker are scoped to `/`). A hosting
   preview URL (e.g. a deploy preview on a static host) also qualifies: it is
   a trusted HTTPS origin.
2. On the phone, open the HTTPS URL in the browser
   (Chrome on Android; Safari on iOS).
3. Install: Chrome Android — menu → "Install app" (or "Add to Home screen");
   Safari iOS — Share → "Add to Home Screen".
4. Launch the installed icon: the shell should open standalone, and
   Overview ↔ Settings navigation should work. Reloading the installed app
   after first load should still open the shell (worker cache).

### Option B — phone-on-LAN dev server (development only)

For iterating on a phone against your own machine, serve the **dev server**
over HTTPS with a locally trusted certificate. This is a development
convenience only — it is not production hosting and not install proof.

With [mkcert](https://github.com/FiloSottiglia/mkcert) (creates a local CA
your devices can trust):

```powershell
# once: install the local CA on this machine
mkcert -install

# in web/: create a cert for this PC's LAN address (adjust the IP)
New-Item -ItemType Directory -Force .certs
mkcert -cert-file .certs/dev-cert.pem -key-file .certs/dev-key.pem 192.168.1.50 localhost 127.0.0.1

# point Vite at the certs and expose the dev server on the LAN
$env:WEB_DEV_CERT_PATH = ".certs/dev-cert.pem"
$env:WEB_DEV_KEY_PATH = ".certs/dev-key.pem"
npm run dev -- --host
```

Then open `https://192.168.1.50:5173` on the phone. The phone must trust the
mkcert CA (`mkcert -CAROOT` shows its folder; install `rootCA.pem` on the
phone) or the browser will reject the certificate. The service worker is not
registered in dev builds, so this path proves layout/navigation only. The
same two env vars also work with `npm run preview` for testing the production
build on the LAN.

Certificates and keys stay local: `.certs/` and `*.pem`/`*.key`/`*.crt` are
gitignored in this directory. Never commit them.

## Verification (local, no phone)

From `web/`, after `npm ci`:

```bash
npm run typecheck
npm run build
npm run preview   # in another terminal / background
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:4173/                     # 200
curl -s http://localhost:4173/manifest.webmanifest | python -m json.tool            # valid JSON, required fields
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:4173/sw.js                # 200 at root scope
grep -o 'serviceWorker' dist/assets/*.js | head -1                                  # registration snippet in bundle
```

These checks prove the build, manifest, and worker file are servable. They
are **not** phone proof: real-phone launch/install and worker activation on a
trusted HTTPS origin must still be done on the owner's device (Option A).

## Layout

```
index.html            shell markup, manifest/icon links
public/
  manifest.webmanifest
  sw.js               shell-only service worker
  favicon.svg
  icons/              self-drawn PNG icons (192 / 512 / maskable / apple-touch)
src/
  main.ts             entry: render, hash routing, worker registration
  router.ts           #/ and #/settings routes
  views.ts            inert Overview / Settings placeholders
  config.ts           public env presence (VITE_SUPABASE_URL)
  styles.css          responsive shell styles (light/dark)
vite.config.ts        optional local-HTTPS dev/preview via env cert paths
```
