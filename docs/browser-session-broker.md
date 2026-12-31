# Browser Session Broker

## Scope

A separate Cloudflare Worker service for on-demand Ubuntu desktop sessions. It does not modify the deployed compute Control Plane or RemoteView Workers.

## API contract

- `POST /v1/browser-sessions` — create a session. Requires `Authorization: Bearer SESSION_API_TOKEN`; accepts exactly `ttlSeconds` (60–3600) and a UUID `idempotencyKey`. The broker dispatches only the allow-listed GitHub Actions workflow.
- `GET /v1/browser-sessions/{id}` — read status; admin bearer token required.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner status update; requires a valid GitHub Actions OIDC token with configured audience, repository, branch and workflow ref.
- `POST /v1/browser-sessions/{id}/stop` — records a stop request. GitHub Actions cancellation is not yet implemented.

## Fixed dispatch target

- Repository: `vladleopold/ci-cd`
- Workflow: `linux-browser-desktop.yml`
- Ref: `main`

Callers cannot supply a workflow, repository, ref, URL, command or runner label.

## Persistence

Session records and idempotency mappings are stored in one SQLite-backed Durable Object namespace, `BrowserSessionStore`. A single named registry object serializes writes; creation claims the idempotency key and inserts the session in one storage transaction. This avoids the account's exhausted D1 (10/10) and KV (10/10) namespace quotas and does not reuse existing RemoteView namespaces.

The Worker entrypoint exports the Durable Object class. Wrangler declares the binding and a `new_sqlite_classes` migration. Cloudflare provisions the namespace on first successful Worker deployment; the source/configuration alone does not mean the namespace exists yet.

## Required configuration before deployment

1. Set Worker secrets `SESSION_API_TOKEN` (random, at least 40 characters) and `GITHUB_DISPATCH_TOKEN` (GitHub App installation token or fine-grained token with Actions workflow dispatch permission limited to `vladleopold/ci-cd`).
2. Configure the runner workflow to request OIDC audience `symbiotyc-browser-session-broker`, use the exact workflow ref in Wrangler vars, and heartbeat this broker. Do not enable remote viewing until this handshake is verified.
3. Add GitHub run cancellation to the stop path.
4. Add an authenticated outbound VNC/RFB-to-WebSocket transport and protect the viewer with Cloudflare Access before exposing any remote desktop endpoint.

## Deployment status

The original D1-backed broker source was merged in PR #35 but was not deployed. This branch replaces D1 persistence with SQLite-backed Durable Objects and adds storage contract tests. It is not deployed or live yet. No existing production/staging database, KV namespace or RemoteView Worker was changed.

The current CI runner still binds x11vnc/noVNC to loopback only. It must not be exposed through a public tunnel without VNC authentication and Access protection.
