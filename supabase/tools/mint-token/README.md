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
  reads it by path and prints only the minted JWT.

## Mint

```bash
cd supabase/tools/mint-token
go run . -key ../../../.tmp/tc-signing-key.jwk -workspace <workspace-id> -days 180
```

The token goes to stdout; a non-secret summary (`kid`, workspace,
subject, expiry) goes to stderr and is safe to log. Load the token as
`TC_SUPABASE_ACCESS_TOKEN` in the daemon's secret channel next to
`TC_SUPABASE_API_KEY` (the publishable key).

## Revocation

A minted token cannot be revoked individually before `exp`. Shorten
lifetime, re-mint freely (older tokens stay valid until their own
`exp`), or rotate/revoke the signing key in the dashboard to kill
every token signed with it (JWKS propagation can lag ~10 minutes).

## Verify locally

```bash
go test ./... && go vet ./...
```
