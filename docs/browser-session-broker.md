# Browser Session Broker

## Scope

This is a separate Cloudflare Worker service for on-demand Ubuntu desktop sessions. It does not modify the deployed compute Control Plane or RemoteView Workers.

## API contract

- `POST /v1/browser-sessions` — create a session. Requires `Authorization: Bearer SESSION_API_TOKEN`; accepts exactly `ttlSeconds` (60–3600) and a UUID `idempotencyKey`. The broker dispatches only the allow-listed GitHub Actions workflow.
- `GET /v1/browser-sessions/{id}` — read status; admin bearer token required.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner status update; requires a valid GitHub Actions OIDC token with the configured audience, repository, branch and workflow ref.
- `POST /v1/browser-sessions/{id}/stop` — records a stop request. GitHub Actions cancellation is not yet implemented.

## Fixed dispatch target

The broker can dispatch only:

- Repository: `vladleopold/ci-cd`
- Workflow: `linux-browser-desktop.yml`
- Ref: `main`

Callers cannot supply a workflow, repository, ref, URL, command or runner label.

## Required configuration

Wrangler variables are in `wrangler.toml`. Before deployment:

1. Provision a dedicated D1 database and replace the placeholder `database_id`.
2. Apply `migrations/0001_browser_sessions.sql`.
3. Set Worker secrets `SESSION_API_TOKEN` (random, at least 40 characters) and `GITHUB_DISPATCH_TOKEN` (GitHub App installation token or fine-grained token with Actions workflow dispatch permission limited to `vladleopold/ci-cd`).
4. Configure the runner workflow to request OIDC audience `symbiotyc-browser-session-broker`, use the exact workflow ref in Wrangler vars, and heartbeat this broker. Do not enable remote viewing until this handshake is verified.
5. Add GitHub run cancellation to the stop path.
6. Add an authenticated outbound VNC/RFB-to-WebSocket transport and protect the viewer with Cloudflare Access before exposing any remote desktop endpoint.

## Current deployment status

The source was merged in PR #35 and the contract tests pass in Linux CI. It is **not deployed**. Cloudflare account currently has its D1 database limit reached (10/10) and KV namespace inventory at 10/10. No existing production/staging database or RemoteView KV namespace was reused. The D1 ID in Wrangler is intentionally a placeholder.

The current CI runner still binds x11vnc/noVNC to loopback only. It must not be exposed through a public tunnel without VNC authentication and Access protection.
