# Contract fixtures

Synthetic samples (obviously fake ids and tokens only) naming the exact
wire shapes the integration suite asserts against. Provenance per file:

- `discovery-endpoint.json` — daemon writes this shape to
  `<workspace>/.tmp/daemon/endpoint.json` from the `Discovery` struct in
  `daemon/internal/transport/transport.go` (`listen_addr`, `base_url`,
  `token_file`, `workspace_id`); the extension validates it in
  `src/daemon/discovery.ts`.
- `route-payloads.json` — shapes hand-built from the daemon structs:
  health `Payload` (`daemon/internal/health/health.go`), poll/ack
  envelopes (`daemon/internal/transport/handlers.go`: `Envelope`,
  `pollResponse`, `ackResponse`, with inbox row identity
  `inbox:<id>` from `daemon/internal/delivery/change.go`), question
  wait result + view (`daemon/internal/transport/question_handlers.go`),
  and the stored task row (`daemon/internal/postgrest/operations.go`
  `TaskRow`).

No fixture carries a real credential, workspace id, or endpoint.
