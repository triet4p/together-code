# Together-code web (phone PWA shell)

TypeScript + Vite single-page app for the phone (one codebase for phone and
desktop browser). It is installable, navigable, and responsive, with a web app
manifest and a shell-plus-push service worker. Implemented features: owner
sign-in and self-registration (email + password via Supabase Auth, session
state machine, server-side membership probe), workspace selection with
agent health/freshness, a
read-only plans/tasks progress board, answering pending `tc_ask` questions,
sending inbox messages to the selected workspace's current main, live
Realtime updates with stale/offline labelling, and Web Push opt-in (sender
code in `supabase/functions/push-sender/`). Nothing is simulated: every view
reads live Supabase rows through the owner's RLS membership, and phone writes
go only through the guarded owner RPCs. The app is hosted on Vercel (owner
deployment; this repo's `web/` is the source) and tier-1 proven on the
owner's Android phone; iOS remains unmeasured. Current status is stated
plainly under “Limitations and current status” below.

## Prerequisites

- Node.js `>=22` (see `engines` in `package.json`) and its bundled npm.
- All commands below run from this `web/` directory.

## Setup

```bash
npm ci            # clean install from the committed lockfile
npm run typecheck # tsc --noEmit
npm test          # vitest unit tests (session state machine, epoch guard, views)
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
- `VITE_SUPABASE_PUBLISHABLE_KEY` — public publishable (anon-equivalent) key.
  Sign-in creates the client only when both values are present; with none
  set the app renders a "Not configured" state and never crashes.
- `VITE_VAPID_PUBLIC_KEY` — public Web Push (VAPID) application server key.
  Leave unset/empty to hide the push opt-in entirely (the feature then
  reports “not configured”; in-app pending-question indicators are
  unaffected). Only the public key ever reaches the browser — the matching
  private key lives solely in the Edge Function secrets (see “Web Push
  notifications” → Configuration and custody). Current value is also kept
  in the gitignored `.keys/vapid-public.txt` for the hosting step.

The app renders with no `.env.local` at all; with none set it shows the
"Not configured" state. Never put a secret,
service-role key, daemon credential, or signing key in `.env.local` — Vite
embeds `VITE_*` values in the public bundle. `.env.local` is gitignored.

## Owner sign-in and account provisioning

Sign-in is **email + password** via Supabase Auth (`signInWithPassword` in
`src/supabase-client.ts` / `src/session.ts`). The password flow uses **no
email redirect and no OAuth**, so no redirect-URL allowlist needs to be
configured for this app on any origin it is served from (localhost, a LAN
HTTPS preview, or a hosted HTTPS build).

Self-registration is available in the app: the auth screen's
**Create account** toggle submits email + password via Supabase Auth
(`signUp`). What happens next depends on the project's live auth
settings — observed 2026-12-21, `disable_signup=false` and
`mailer_autoconfirm=false`, i.e. sign-up is enabled and a confirmation
email is required:

- automatic confirmation (`mailer_autoconfirm=true`, a session is
  returned): the new account continues into the signed-in flow exactly
  like password sign-in;
- confirmation by email (no session; the live setting,
  `mailer_autoconfirm=false`): the app shows "Account created.
  Check your email for a confirmation link, then sign in." and stays
  signed out until the link is followed and the user signs in;
- errors (invalid email, weak password, sign-up disabled on the
  project after deploy): the server's message is shown inline and the
  form stays usable.
- an expired or already-consumed confirmation link: the notice's
  **Resend confirmation email** button sends a fresh link to the
  address just registered (sending/sent/error states are shown inline;
  rate-limit refusals surface as one generic wait message).

### Email confirmation redirect URLs (required project setup)

Sign-up and resend pass the serving origin as `emailRedirectTo`
(derived at call time in `src/supabase-client.ts`), so the
confirmation link returns to the origin the user registered from —
production, a preview, or localhost — **only if that origin is in the
project's redirect allowlist**. Supabase silently falls back to the
project Site URL for any origin that is not allowlisted, which is how
a confirmation link can end up at a dead `localhost:3000` default.
The app sends the origin plus a trailing slash (`<origin>/`) so these
`/**` patterns match uniformly. Required Dashboard setup —
Authentication → URL Configuration:

- **Site URL**: the production origin, `https://together-code.vercel.app`.
- **Redirect URLs** allowlist — all three patterns:
  - `https://together-code.vercel.app/**` (hosted app),
  - `http://localhost:5173/**` (Vite dev),
  - `http://localhost:3000/**` (alternate dev server).

Troubleshooting `otp_expired`: a confirmation link that lands back
with an `access_denied` / `otp_expired` error fragment (the app never
reads tokens out of the URL) means the link expired or was already
consumed — mail scanners and link prefetchers can consume a
single-use link before the user clicks it. Do not retry the old link:
use **Resend confirmation email** on the notice, then open the fresh
link promptly.

The app reads `disable_signup` from the public
`GET /auth/v1/settings` endpoint at startup (`fetchSignUpEnabled` in
`src/supabase-client.ts`) and hides the registration toggle when it is
true. Registration creates an **account only**: it grants no workspace
access by itself, and arbitrary registrants gain nothing. Workspace
access is then fully self-service in the app:

1. Register with **Create account**, follow the confirmation email when
   one is required (the live setting above), and sign in.
2. With no membership yet, the "No workspace access" screen offers both
   paths:
   - **Join workspace** — enter an invite code obtained from that
     workspace's owner or a member. A code grants membership in that one
     workspace only, works once, and expires after 7 days.
   - **Create workspace** — name a new workspace; you become its first
     member and can invite others. A created workspace is empty (no
     agents) until a daemon runs in a folder bound to that workspace ID
     and registers it.
3. Members invite others from **Settings → Invite a member** (for the
   workspace selected in the Overview picker). The code is shown once —
   copy and share it securely at that moment; it cannot be retrieved
   later.

Invite codes have the form `TC-XXXX-XXXX-XXXX-XXXX`: 16 characters from
a 32-symbol alphabet with no ambiguous glyphs (no `0/O/1/I`) — 80 bits
of entropy. (An 8-character form cannot reach 64 bits from an
unambiguous alphabet, hence the four groups.) Codes are generated
server-side by the `mint_workspace_invite` RPC; only the SHA-256 hash of
the code is ever stored (`public.workspace_invites`, RLS deny-all, no
client grants), so the database never holds a usable code. Joining
(`join_workspace_with_code`), creating (`create_workspace`), and minting
all require a signed-in owner identity, and minting additionally
requires current membership in the target workspace — all enforced
server-side in `supabase/migrations/0008_workspace_invites.sql`
(join-hash fix in `0009_join_code_hash_fix.sql`).

Operator fallback (no app needed): generate a code with a CSPRNG, e.g.
`python3 -c "import secrets; a='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
c=''.join(secrets.choice(a) for _ in range(16));
print(f'TC-{c[0:4]}-{c[4:8]}-{c[8:12]}-{c[12:16]}')"`, then insert only
its hash via trusted SQL (SQL editor / migration runner), with a 7-day
expiry:

```sql
insert into public.workspace_invites (workspace_id, code_hash, created_by, expires_at)
values (
  '<workspace id>',
  encode(extensions.digest(upper(btrim('<PLAINTEXT CODE>')), 'sha256'), 'hex'),
  '<operator auth user uuid>',
  now() + interval '7 days'
);
```

The plaintext exists only in the operator's hands from that point;
never store it in the database, logs, or tickets. Revoke an unused code
with `delete from public.workspace_invites where id = '<invite uuid>';`.

An administrator can still provision an account directly, as a fallback:

1. Create the Auth user in the app via **Create account**, or
   alternatively Supabase Dashboard → Authentication → Users →
   "Add user" (set email + password, confirm), or the Auth Admin API:
   `POST /auth/v1/admin/users` with the service-role key (server-side only,
   never in this app or in `.env.local`).
2. Grant workspace membership with SQL in the Supabase SQL editor (trusted
   server-side only; the `workspace_owners` table grants nothing to
   browsers, so clients cannot read or modify it):

   ```sql
   insert into public.workspace_owners (user_id, workspace_id)
   values ('<auth user uuid>', '<workspace id>');
   ```

   Revoke with the matching `delete from public.workspace_owners where
   user_id = '<uuid>' and workspace_id = '<id>';`. Effect is immediate.
3. Fill `.env.local` with the public `VITE_SUPABASE_URL` and
   `VITE_SUPABASE_PUBLISHABLE_KEY`, rebuild/reload, and sign in.

Security notes: an invite code is a credential — treat it like a
password (share it only with the intended person, only over a private
channel, never in a ticket or log). Every join failure — unknown,
already used, expired, or mistyped — returns the same generic error
("Mã mời không hợp lệ hoặc đã hết hạn"), so responses never reveal
whether a code exists. Registration alone still grants nothing: access
begins only when the signed-in user creates a workspace or joins one
with a valid code from a member.

Session behavior (`src/session.ts`): the client persists the session in
browser storage (`localStorage`, supabase-js's default storage key) and
auto-refreshes tokens; the session is restored on reload. After sign-in the
app probes `workspaces` through the owner-read RLS policy — zero rows means
the account has no membership and the app shows the "No workspace
access" screen with the join-by-code and create-workspace forms (plus
retry + sign-out), never an anonymous fallback. A successful join or
creation re-runs the probe so the workspace picker shows the new
workspace immediately. Sign-out (or a refresh failure) clears the local
identity immediately and bumps an epoch counter; async callers use
`currentEpoch()` / `isCurrent(epoch)` / `runGuarded(epoch, work)` so
in-flight responses from a previous identity are dropped instead of
restored.

Routing is hash-based (`#/` Overview, `#/settings` Settings) so the shell
works on any static host with no rewrite rules; the hash never reaches the
server.

## Workspaces and agent health

Signed in, the Overview shows a workspace picker and the selected
workspace's agents. Everything is keyed by workspace **ID**; display names
are display text only. When two visible workspaces share a display name,
the picker appends a short ID suffix (e.g. `Shared …ab12`) so the entries
stay distinguishable. The selected workspace ID is persisted in
`localStorage` under `together-code:selected-workspace-id`; on load it is
validated against the workspaces visible to the signed-in account
(RLS-enforced membership) and falls back to the first visible workspace —
a stored ID for an inaccessible workspace is never rendered. Switching
workspace clears the previous workspace's agent rows synchronously and
drops any late fetch for the old selection (session epoch + selection
generation), so no stale rows cross over.

Each agent row shows role, agent ID, status, and last-seen time (relative
age, with the absolute heartbeat timestamp as the time element's title).
The persisted `agents.status` is shown verbatim **except** one local
derivation:

- The OMP extension sends a heartbeat per registered session every 10
  seconds, stamping that session's own `agents` row — those per-session
  beats are what drive `last_heartbeat_at`. The daemon's separate workspace
  heartbeat (15s default) is entrypoint-level liveness for at most one
  configured agent identity: it is **not** per-session agent liveness, it
  never beats the rows the extension registers, and it is not the cadence
  this rule uses.
- `online` with a heartbeat at most 30 seconds old (three beats) → **Live**.
- `online` with a heartbeat older than 30 seconds (or none recorded) →
  **Stale (derived)** — a purely local label; nothing is written back.
- Persisted `offline`, `stale`, and `attention_needed` are always shown
  as-is, regardless of heartbeat age.

Displayed ages recompute every 5 seconds without refetching; agents are
refetched when the selection changes or the session signs in. The phone
only ever runs read-only selects against `workspaces`, `agents`, and the
progress-board tables (`plans`, `tasks`, `task_dependencies`, `events`).

## Progress board

Below the agent list, the Overview shows a read-only progress board for
the selected workspace: plans grouped with their tasks, a "No plan"
bucket for tasks that name no plan (they are never dropped or forced
into a plan), per-state task counts derived from the fetched rows, and
the most recent workspace events (newest first, at most 50). Switching
workspace clears the previous board synchronously and drops late
fetches, reusing the same session-epoch + selection-generation guard as
the agent list.

Each task row shows its title, its `tasks.state` verbatim (`pending`,
`ready`, `in_progress`, `in_review`, `done`, `blocked`), assignee when
recorded (`Unassigned` otherwise), blocked reason and next action for
blocked tasks, dependency links resolved to task titles in both
directions (`Depends on` / `Blocked by`; a reference to a task outside
the fetched set renders as `missing task #<id>`), created/updated
timestamps, and any evidence references as plain text. Evidence is
never fetched or linked to content — the three reference columns
(`evidence_link`, `evidence_ref_id`, `evidence_digest`) render as text
only. Archived plans stay visible with an `archived` badge. Event rows
show `kind`, `event_id`, time, and the payload as bounded plain text —
the `events` table has no actor/subject columns, so whatever a writer
recorded lives in `payload`.

The board only ever runs read-only selects (`plans`, `tasks`,
`task_dependencies`, `events`, each scoped by `workspace_id` plus RLS),
and it refetches only on selection change, sign-in, or the Refresh /
Retry buttons — there is no polling.

## Questions

Below the agent list, the Overview also shows the selected workspace's
pending questions (`questions` rows still `pending`, for the selected
workspace only). Each row shows the prompt as plain text, the asking
agent and session when recorded, the created time, and its deadline
state. Prompts and stored answers always render as text, never markup.

Answering a question works as follows:

- Type in the labelled answer box (character count shown against the
  4000-character limit, judged after trimming — the same rule the server
  enforces) and choose **Send answer**. Blank or over-long answers are
  rejected in the browser without contacting the server.
- The submit button is disabled while a submission is in flight, so a
  double tap cannot send twice from this client.
- The answer is committed only through the server-side
  `owner_answer_question` operation — the phone never updates the
  `questions` table directly. That operation atomically moves the row
  from `pending` to `answered` with your trimmed answer, so exactly one
  answer can ever be recorded for a question: a later submission (from
  another window or device) cannot overwrite the stored one.
- If the operation errors or its result is uncertain (for example the
  connection dropped), the app reads the question back before deciding:
  a stored answer matching what you sent shows as your recorded answer;
  a different stored answer shows an "Already answered" view with that
  text; a still-pending row shows a retryable error and keeps your draft.

Expiry: when a pending question's `timeout_at` deadline has passed
(compared against the current time), the row is labelled **Expired**
and offers no answer form. This is a display/actionability label only —
the stored status is never rewritten to `timed_out` by the phone, no
waiter is implied, and the server operation likewise refuses answers
after the deadline. A question with no deadline shows "No deadline" and
stays answerable; a future deadline shows the deadline and the time
remaining. Switching workspace or signing out drops any in-flight
submission result for the previous selection/identity.

## Inbox

Below the pending questions, the Overview also shows **Send a message**
for the selected workspace: a labelled message box (character count
against the 4000-character limit, judged after trimming — the same rule
the server enforces) and a **Send** button. Blank or over-long messages
are rejected in the browser without contacting the server, and the
button is disabled while a send is in flight, so a double tap cannot
send twice from this client. Under the compose box, **Sent messages**
lists the selected workspace's recent messages with their status and
times; the list refreshes when you switch workspace, after a confirmed
send, or via its Refresh button.

Delivery is workspace-level: a message goes to the selected workspace
as a whole, never to a chosen agent or session. Whichever main session
is currently connected for that workspace picks it up when running —
there is no target picker, and the phone never picks an agent for you.

Status labels in the compose outcome and the sent list are taken from
the stored row:

- **Queued** — the row was recorded (`pending`). Queued — the agent
  picks this up when running; queued does not mean delivered/acked.
  Nothing is promised about how soon, or whether, a running agent will
  act on it.
- **delivered** / **acked** — shown as stored once the receiving side
  has taken the message / confirmed the handoff. The phone itself
  never marks a message delivered or acked.

Each **Send** is one intentional message action. If its result is
uncertain (for example the connection dropped), the app first reads the
stored message back before deciding what to show: a stored message
matching yours shows as **Queued**; no stored message shows a retryable
error and **Retry** resends that same action — retrying never creates a
second copy just because the first attempt's reply was lost. If the
stored message for that action differs from yours, both are shown
read-only with an explanation and nothing is overwritten; choose
**New message** to abandon that action and write a fresh one. After a
message is Queued, **New message** clears the compose box, and sending
the same text again from there is a new intentional message (a second
row). Drafts are kept per workspace in memory only while the app stays
open; switching workspace or signing out drops any in-flight result,
and signing out forgets drafts.

The phone never writes the `inbox` table directly and never changes a
message's status: sends go only through the server-side
`owner_enqueue_inbox` operation, scoped to the selected workspace.

## Live updates, connectivity and stale data

While signed in, the Overview keeps one live Realtime subscription for the
selected workspace. Agent, plan, task, question and message changes made
elsewhere appear in the app without a manual refresh: a change notification
only tells the app “something changed”, and the app then refetches the
workspace's rows through the same authorized reads it always uses (never
rendering the notification payload itself). Notifications that arrive in a
burst are collapsed into one refetch. There is no polling: the app refetches
on reconnect, when it returns to the foreground, when you switch workspace,
and when you tap **Refresh** — nothing else.

The status line under the workspace picker names four different signals —
they are not the same thing:

- **Network link** is the browser's online/offline hint. It is a hint only:
  the status line reads `Offline` when the browser reports no link, even
  before the live subscription notices.
- **Realtime health** is the workspace subscription itself (`Live`,
  `Reconnecting…`, or `Connection closed` in the status line). It is about
  *whether change notifications can arrive*, not about whether the agents
  are alive.
- **Snapshot freshness** — the **Updated …** time next to `Live` — is when
  the data on screen was last
  successfully refreshed while live. While reconnecting or offline the
  status line instead says the data shown is stale and when it was last
  refreshed.
- **Agent heartbeat age** is the per-agent “last seen” age in the Agents
  list (see Workspaces and agent health). An agent can look stale there
  while the connection status is `Live`, and vice versa.

While reconnecting or offline, the data already on screen stays visible,
labelled stale, and **sending is paused**: the answer and message buttons
are disabled with an explanation, and your draft stays in the box. Nothing
is queued in the browser and nothing is sent automatically when the
connection returns — after reconnecting, the app refetches the current
rows (so deleted rows disappear and changed rows update), and you send by
hand as usual. (A message whose send result was uncertain keeps its
manual **Retry**, which resends that same action once you are live again;
reconnecting alone never retries it.)

Refreshing with the status line's **Refresh** button refetches what the
server currently allows you to see — and when the connection has closed
outright, Refresh also reconnects the live subscription. While offline,
Refresh leaves the stale view exactly as it is (no refetch is attempted
against a dead network, and your signed-in session is never dropped for
it); the refetch happens when the link returns. If your access to the
selected workspace was revoked, the workspace disappears after that
refetch and the app falls back to
another visible workspace (or the no-access state), clearing the previous
workspace's rows.

## Service worker and cache scope

`public/sw.js` is served from the site root in production builds and
registered by the app entry point (`src/main.ts`), only in production builds
and only on secure origins. Registration failure is non-fatal: the shell
renders and navigates without a worker.

Cache scope is intentionally narrow. The versioned cache
(`together-code-shell-v2`) may contain only:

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

## Web Push notifications

With push configured, the Overview (after sign-in and workspace
selection — never on load, never before sign-in) shows a
**Notifications on this device** card bound to the selected workspace:

- **Enable notifications** asks the browser for permission (from that
  button press) and subscribes this device. The subscription row is
  bound to your account and the selected workspace; switching workspace
  and enabling again rebinds the same device subscription. The lock
  screen shows only a generic count (`<n> câu hỏi đang chờ`) — never a
  workspace name, question text, or any other content. Tapping the
  notification opens the app at the Overview with its
  pending-questions section scrolled into view.
- **Turn off notifications on this device** unsubscribes in the browser
  and deletes the server row. Signing out does the same automatically
  (before the session is cleared); if that cleanup fails, sign-out
  still completes and the sender deletes the dead row on the next
  404/410 from the push service.
- If the browser cannot do Web Push, permission is denied, or push is
  not configured (`VITE_VAPID_PUBLIC_KEY` unset — the card is then
  hidden entirely), nothing changes in the app: pending questions
  still appear in the Overview whenever you open it.

Supported targets (per the platform matrix assessed before this
feature): Android Chrome, and iOS/iPadOS 16.4+ **Home Screen** PWA
(permission asked from a user gesture; push does not work in a Safari
tab). Desktop browsers are best-effort. A service worker, HTTPS (or
localhost), and a granted permission are prerequisites everywhere.

How delivery works: inserting a `pending` question fires a database
trigger (`supabase/migrations/0007_push_webhook.sql`) that POSTs only
`{question_id, workspace_id}` plus a Vault-held `x-webhook-secret`
header to the Supabase Edge Function `push-sender`
(`supabase/functions/push-sender/`). The sender re-checks that each
subscription's user is still an owner-member of the workspace (it runs
with the service role, bypassing RLS), sends the count-only payload
through the browser's push service under the server-side VAPID key,
and deletes rows the push service reports gone (404/410). Subscription
endpoints and key pairs are per-device secrets: owned-row RLS only
(`push_subscriptions`, migration 0006), never logged, never rendered.
One accepted residual: pg_net's `net.http_request_queue` briefly holds
the outbound headers (including `x-webhook-secret`) at SQL level under
its install-default PUBLIC grant (table owned by `supabase_admin`; the
migration runner cannot revoke it — verified live). The `net` schema
is not exposed through PostgREST, queue rows are deleted by the worker
after sending, and this is a single-owner project; revisit if the
schema is ever API-exposed or the project gains other users.

Configuration and custody:

- `VITE_VAPID_PUBLIC_KEY` — the **public** VAPID key, set like the other
  `VITE_*` values (see Configuration). Current value (also in
  `.keys/vapid-public.txt`, gitignored):
  `BNe9QOwZkEFaO5_Hqlkifl1eLgIaOzzE87MNM8nQ5guKQGVonK1v-odRzSDQGnBxSzct6MRObawqV6nFQGESPew`
- The matching **private** key exists only as the Edge Function secret
  `VAPID_PRIVATE_KEY` and the gitignored backup `.keys/vapid-private.pem`.
  Never put it (or `PUSH_WEBHOOK_SECRET`, or any service-role key) in
  `web/` or any `VITE_*` variable.
- Rotating the VAPID keypair invalidates every existing subscription:
  after rotation every device must opt in again. Changing only the
  VAPID subject (`VAPID_SUBJECT`, currently
  `mailto:owner@example.invalid`) is safe and needs no resubscribe.

Hosting on Vercel: import the GitHub repo once, set **Root Directory =
`web/`** and the Vite framework preset, and add exactly three
environment variables (all public): `VITE_SUPABASE_URL`,
`VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_VAPID_PUBLIC_KEY`. Routing is
hash-based, so no rewrite rules are needed; the production
`*.vercel.app` origin is the PWA origin subscriptions bind to.
Deploying the sender (one-time, needs a Supabase personal access token
with management rights — the service-role key cannot deploy functions):

```bash
# Edge secrets: PUSH_WEBHOOK_SECRET (must match Vault push_webhook_secret),
# VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (base64url raw scalar), VAPID_SUBJECT
# --no-verify-jwt (also set as verify_jwt = false in supabase/config.toml):
# the pg_net trigger sends no Authorization header; the function
# authenticates via x-webhook-secret instead (401 when unset/mismatched).
supabase secrets set --env-file <secrets-file> --project-ref <ref>
supabase functions deploy push-sender --no-verify-jwt --project-ref <ref>
```

## Running it on a phone: secure-origin options

A service worker and installability require a **secure origin** (HTTPS, or
`localhost` on the same device). Plain HTTP over the LAN IP is not a secure
origin on a phone — it cannot register a worker or install the app, and must
never be treated as install proof. The two supported options:

### Option A — hosted production build (install proof path)

Hosted deployment is **done** (owner deployment; see “Limitations and
current status”): the repo was imported in Vercel with Root Directory
`web/` and the Vite preset, the three public env vars
(`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`,
`VITE_VAPID_PUBLIC_KEY` — values per Configuration above) were added, and
the production origin is `https://together-code.vercel.app`. The
`push-sender` deploy commands in “Web Push notifications” were run with an
owner `sbp_` token (sender ACTIVE; redeploy needs a fresh token). Install
and push tier-1 proofs below were run from this origin on Android.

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

## Integrated phone smoke (live gate, not part of `npm test`)

`test/smoke/` holds the repeatable live harness for the integrated
phone-to-agent flows (progress, ask answer, inbox send, network
interruption) plus its runbook and acceptance matrix:
[`test/smoke/README.md`](test/smoke/README.md). It provisions isolated
fixture workspaces/users and real per-workspace daemons against the
live project, keeps every accepted actor step on its real actor (phone
owner / live agent session), and tears down exactly what it created
with an absence proof. Prerequisites include a deployed trusted-HTTPS
app URL (record it as `SMOKE_APP_URL`; see the hosting/env notes above)
and the phone install steps in "Option A". From `web/`:

```bash
npm run smoke:up                          # provision one isolated run + daemons
npm run smoke:check -- --run <id> --agent <agent_id>   # redacted live readbacks
npm run smoke:drive -- --run <id> --mode observe       # real RPC session + trace correlation
npm run smoke:drive -- --run <id> --mode ask              # hold tc_ask open; answer on phone meanwhile
npm run smoke:drive -- --run <id> --mode inbox --dedup <key>  # idle session; watch dedup to acked
npm run smoke:drive -- --run <id> --mode ask --abort-after-pending  # abort row-invariance case
npm run smoke:down -- --run <id>          # teardown + zero-residue proof
```

`--prompt <text>` overrides the observe-mode initial prompt. See
[`test/smoke/README.md`](test/smoke/README.md) for drive modes and the
acceptance matrix. Desktop-browser or component evidence for these flows
is lower-tier fallback only and never substitutes for the installed-phone run.

## Limitations and current status

Stated plainly, so no reader mistakes implemented code for completed proof:

- **Hosted sender is deployed.** `push-sender` is ACTIVE (v1,
  `verify_jwt=false`) on the Supabase project, deployed with an owner
  `sbp_` token (the token file was deleted machine-side afterwards;
  dashboard revocation is the owner's step). Redeploying needs a fresh
  personal access token with management rights (the service-role key
  cannot deploy functions) and the four Edge secrets — exact commands in
  “Web Push notifications” above.
- **Installed-phone tier-1 proof is complete on Android.** On the owner's
  Honor ALT-L32 (MagicOS 8, Android 14, Brave 1.101.67/Chromium 159)
  with the installed PWA over `https://together-code.vercel.app`: push
  was delivered backgrounded with owner-confirmed sighting + tap and
  revoke stopped delivery (T10), and smoke rows F1–F5 plus the F3.4 abort
  case passed with teardown absence proven (T11). Accepted limits: phone
  captures are owner-attested (not archived); beta cross-workspace
  exclusion is proven at row/trace level; inbox attribution is via the
  daemon trace (row target fields are null by design); the offline UI
  wording is owner-attested. Desktop-Chrome and component evidence
  behind them is lower-tier fallback only. To re-run the live gate:
  `SMOKE_APP_URL=https://together-code.vercel.app npm run smoke:up`, the
  F1–F5 phone steps in [`test/smoke/README.md`](test/smoke/README.md),
  then `npm run smoke:down` for teardown + absence proof.
- **iOS is unmeasured.** The supported iOS target is iOS/iPadOS 16.4+
  Home Screen PWA (push does not work in a Safari tab), but no iOS device
  was available, so no iOS observation exists. Do not infer iOS behaviour
  from Android/desktop evidence.
- Sprint close-out mapping lives in
  `artifacts/sprint-4/evidence/T12.md`; its re-close-out section
  (2026-12-21) maps M3.1–M3.8 to this tier-1 evidence with the proposed
  exit verdict (Main owns the decision record).

## Layout

```
index.html            shell markup, manifest/icon links
public/
  manifest.webmanifest
  sw.js               shell service worker + Web Push notification display
  favicon.svg
  icons/              self-drawn PNG icons (192 / 512 / maskable / apple-touch)
src/
  main.ts             entry: render, hash routing, worker registration, auth area
  router.ts           #/ and #/settings routes
  views.ts            overview / settings (incl. invite mint) / config views; gated placeholders
  access-view.ts      no-workspace-access view: join-by-code + create-workspace forms
  config.ts           public env values (VITE_SUPABASE_URL, publishable key)
  supabase-client.ts  the one browser client factory (public env only)
  session.ts          session state machine + epoch in-flight guard
  realtime.ts         per-workspace live subscription, invalidation refetch, connection status + submit gate
  workspaces.ts       workspace selection store + agent health/freshness rule
  board.ts            read-only progress board fetch/mapping/store
  questions.ts        pending-question fetch + answer store (RPC-only submit, readback reconciliation)
  push.ts / push-view.ts  Web Push opt-in state/card (subscribe, unsubscribe, sign-out cleanup)
  inbox.ts            inbox compose/send store: dedup-key sends, readback reconciliation, sent list
  inbox-view.ts       inbox compose form and sent-list views
  styles.css          responsive shell styles (light/dark)
vite.config.ts        optional local-HTTPS dev/preview via env cert paths
test/smoke/           live phone-smoke harness + runbook (separate from fast tests)
```
