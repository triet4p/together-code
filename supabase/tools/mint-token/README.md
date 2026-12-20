# mint-token — workspace-scoped Supabase JWT issuer

Issues the daemon's upstream credential: an ES256 JWT signed with the
operator's own imported signing key, carrying `role: authenticated`
and one `workspace_id` claim. Row-level security pins the token to
that single workspace. The publishable API key still travels as the
`apikey` header; this token never replaces it.

## Custody

- Generate the key once with the Supabase CLI:
  `npx supabase gen signing-key --algorithm ES256 > .tmp/tc-signing-key.jwk`
  (`.tmp/` is gitignored; keep the file on the operator machine only).
- Import that JWK in Dashboard → Project Settings → JWT Keys →
  Create standby key, then rotate it to active. The `kid` must appear
  in `https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json`.
- Never print, paste into chat, or commit the private JWK. This tool
  reads it by path; the minted JWT goes to stdout, or — with `-out` —
  straight into the daemon's global credential store
  (`~/.together-code/credentials.json`) and nowhere else. The private
  key itself never enters the repository or the daemon: the daemon
  only ever holds a minted scoped JWT.

## Mint

```bash
cd supabase/tools/mint-token
go run . -key ../../../.tmp/tc-signing-key.jwk -workspace <workspace-id> -days 180
```

The token goes to stdout; a non-secret summary (`kid`, workspace,
subject, expiry) goes to stderr and is safe to log.

### Writing the global credential store directly (`-out`)

Prefer `-out` for installation and rotation — the token never reaches
stdout, a terminal scrollback, or a shell variable. The default
location is the daemon's global credential store,
`~/.together-code/credentials.json` (the daemon home moves with
`TC_HOME`):

```bash
cd supabase/tools/mint-token
go run . -key ../../../.tmp/tc-signing-key.jwk -workspace <workspace-id> -days 180 \
  -out "$HOME/.together-code/credentials.json"
```

`-out` creates the store when absent (an owner-only file in an
owner-only directory, mirroring the daemon's own token-file
discipline) and otherwise preserves its existing `supabase_url`,
`supabase_api_key`, and every other workspace's token verbatim,
replacing only `workspaces[<workspace-id>].access_token`. A
malformed existing store is an error and is left untouched. The
stderr summary gains a `credential_file=<path>` field; stdout stays
empty. For a brand-new store, add `supabase_url` and
`supabase_api_key` (the publishable key) yourself — or run
`tc-daemon login` — this tool never invents them. The daemon reads
the store at startup, so restart it after a mint. A non-empty
`TC_SUPABASE_ACCESS_TOKEN` in the daemon's environment still
overrides the store per-field; no environment is required.

Rotation is simply re-running the `-out` command: it mints a fresh
token and atomically replaces this workspace's entry (older tokens
stay valid until their own `exp`; see Revocation). `tc-daemon login`
can also store a token minted elsewhere (see the daemon README).

## Revocation

A minted token cannot be revoked individually before `exp`. Shorten
lifetime, re-mint freely — with `-out` to replace this workspace's
store entry in place (older tokens stay valid until their own
`exp`) — or rotate/revoke the signing key in the dashboard to kill
every token signed with it (JWKS propagation can lag ~10 minutes).

## Verify locally

```bash
go test ./... && go vet ./...
```
