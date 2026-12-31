# Browser Session Broker

## Scope

A separate Cloudflare Worker service for on-demand Ubuntu desktop sessions. It does not modify the deployed compute Control Plane or RemoteView Workers.

## API contract

- `POST /v1/browser-sessions` — create a session. Requires `Authorization: Bearer SESSION_API_TOKEN`; accepts exactly `ttlSeconds` (60–3600) and a UUID `idempotencyKey`.
- `GET /v1/browser-sessions/{id}` — read status; admin bearer token required.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner status update; requires a valid GitHub Actions OIDC token with configured audience, repository, branch and workflow ref.
- `POST /v1/browser-sessions/{id}/stop` — records a stop request. GitHub Actions cancellation is not yet implemented.

## Fixed dispatch target

- Repository: `SYMBIOTYC/CLOUD-COMPUTE`
- Workflow: `ubuntu-browser-desktop.yml`
- Ref: `main`

Callers cannot supply a workflow, repository, ref, URL, command or runner label.

## Persistence

Session records and idempotency mappings are stored in one SQLite-backed Durable Object namespace, `BrowserSessionStore`. A single named registry object serializes writes; creation claims the idempotency key and inserts the session in one storage transaction. This avoids the account's exhausted D1 (10/10) and KV (10/10) namespace quotas and does not reuse existing RemoteView namespaces.

The Worker entrypoint exports the Durable Object class. Wrangler declares the binding and a `new_sqlite_classes` migration. Cloudflare provisions the namespace on first successful Worker deployment; source/configuration alone does not mean the namespace exists.

## Required configuration before deployment

1. Set Worker secrets `SESSION_API_TOKEN` (random, at least 40 characters) and `GITHUB_DISPATCH_TOKEN` (GitHub App installation token or fine-grained token limited to `SYMBIOTYC/CLOUD-COMPUTE` workflow dispatch).
2. Set GitHub repository variable `SESSION_BROKER_URL` in `SYMBIOTYC/CLOUD-COMPUTE` to the deployed broker URL.
3. Deploy only after CI validates the runner workflow and verify OIDC claims for exact repository, branch, workflow path and audience.
4. Add GitHub Actions cancellation to the stop path.
5. Add authenticated outbound VNC/RFB-to-WebSocket transport and Cloudflare Access protection before exposing any viewer.

## Deployment status

The broker is source-controlled and CI-tested but not deployed. The runner workflow is staged in the Symbiotyc Cloud compute repository; the broker dispatch target is updated in this branch but is not yet deployed or live. No existing production/staging database, KV namespace or RemoteView Worker was changed.

The current runner binds x11vnc/noVNC to loopback only. It must not be exposed through a public tunnel without VNC authentication and Access protection.

## Session lifetime

The broker passes `session_id`, `ttl_seconds` and the store-issued absolute `expires_at` to the fixed workflow. Chromium remains open until that absolute expiry, accounting for VM startup and package installation time. The GitHub Actions job has a 360-minute hard timeout.

The stop route still records a stop request only; it does not cancel the recorded Actions run. The current runner also has no authenticated remote-view transport. These gaps block public interactive sessions.
