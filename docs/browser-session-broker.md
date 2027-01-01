# Browser Session Broker

## Scope

A separate Cloudflare Worker service for on-demand Ubuntu desktop sessions. It does not modify the deployed compute Control Plane or RemoteView Workers.

## API contract

- `POST /v1/browser-sessions` — create a session. No static bearer token is required. Accepts exactly `ttlSeconds` (60–3600) and a UUID `idempotencyKey`.
- `POST /v1/browser-sessions/claim` — runner claims the oldest queued session. Requires a short-lived GitHub Actions OIDC token.
- `POST /v1/browser-sessions/test-seed` — creates a marked, starting-state test session for one GitHub Actions run attempt. Requires the pinned Runner OIDC identity and the explicit `SESSION_TEST_SEED_ENABLED=true` feature flag; disabled by default. It does not enable or call public session creation.
- `GET /v1/browser-sessions/{id}` — read one session using its unguessable UUID capability.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner status update; requires a valid GitHub Actions OIDC token with the configured audience, repository, branch and workflow ref.
- `POST /v1/browser-sessions/{id}/stop` — records a stop request using the UUID capability. Cancelling the GitHub Actions run and stopping the desktop process remain follow-up work.

The session UUID is a bearer capability for status/stop operations. Keep it private and do not place it in public logs or analytics.

## Fixed runner identity

- Repository: `vladleopold/ci-cd`
- Workflow: `linux-browser-desktop.yml`
- Ref: `main`
- OIDC audience: `symbiotyc-browser-session-broker`

The Broker validates the GitHub OIDC signature against GitHub's JWKS and checks issuer, audience, repository, ref, workflow ref, event type, token lifetime, and the exact immutable GitHub subject:

```
repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main
```

The deployed routes were verified on 2027-01-01 with a live GitHub Actions `workflow_dispatch` token:
- `POST /claim` returned HTTP 200 with an empty queue (`{"ok":true,"session":null}`).
- The heartbeat route accepted the same OIDC identity, then rejected an intentionally invalid test payload with HTTP 400 `invalid_run_id` before touching the session store.
- CORS preflight returned HTTP 204 and the exact allow-origin for `https://spineanimator.github.io`; an unlisted origin received HTTP 403.
- Public session creation returned HTTP 503 `session_creation_disabled`.

Claim and heartbeat use no long-lived secrets. A real test-only session was then exercised by Runner workflow run [53115096857](https://github.com/vladleopold/ci-cd/actions/runs/53115096857): the OIDC seed route created a session, the Runner sent two successful `running` heartbeats and one `stopped` heartbeat, read back `status=stopped` with `testOnly=true`, and completed the desktop/loopback-VNC checks. The temporary `SESSION_TEST_SEED_ENABLED` flag was returned to `false` immediately after seed creation; public `SESSION_CREATE_ENABLED` remained `false` throughout.

A schedule-triggered `schedule` event is still not observed, even though the workflow is enabled and its five-minute cron registration was resynced.

## Queue and abuse controls

- Maximum five queued sessions at a time.
- Maximum five accepted session-creation requests per 15-minute window per Cloudflare client IP.
- The client IP is SHA-256 hashed before it is sent to the Durable Object; the raw address is not stored.
- Idempotency keys prevent duplicate session creation on client retries.
- TTL is limited to 60–3600 seconds.

This is a baseline abuse-control layer, not a complete identity or billing system. For a public multi-tenant service, add user identity, quotas and an edge-level rate-limit rule before broad rollout.

## Runner behavior

The GitHub Actions runner polls every five minutes using the `schedule` event and a short-lived OIDC token. It claims at most one queued session per poll. This gives a worst-case normal queue wait of about five minutes, plus runner startup time.

The runner reads the repository variable `SESSION_BROKER_URL` when present and otherwise uses the deployed endpoint `https://symbiotyc-browser-session-broker.vladyslavchaplygin.workers.dev`. The URL is public configuration, not a secret. No `SESSION_API_TOKEN` or `GITHUB_DISPATCH_TOKEN` is needed.

## Persistence

Session records and idempotency mappings are stored in one SQLite-backed Durable Object namespace, `BrowserSessionStore`. A single named registry object serializes writes; creation claims the idempotency key and inserts the session in one storage transaction. This avoids the account's exhausted D1 (10/10) and KV (10/10) namespace quotas and does not reuse existing RemoteView namespaces.

Wrangler declares the binding and a `new_sqlite_classes` migration. Cloudflare provisions the namespace on first successful Worker deployment; source/configuration alone does not mean the namespace exists yet.

## Deployment and security status

The Broker Worker is deployed at `https://symbiotyc-browser-session-broker.vladyslavchaplygin.workers.dev`. Its SQLite-backed `BrowserSessionStore` Durable Object namespace was provisioned by the first deployment. No existing production/staging database, KV namespace or RemoteView Worker was changed. Public session creation remains disabled in the deployed configuration.

The current runner binds x11vnc and noVNC to loopback only. Do not expose either through a public tunnel. Public remote viewing requires an authenticated RFB-to-WebSocket transport and Cloudflare Access protection.

Before broad public rollout, implement run cancellation and active desktop teardown on stop, reclaim abandoned `starting` sessions, add user identity/quotas, and verify a heartbeat against a real test session. Keep public creation disabled until server-side identity and anti-abuse admission are in place.


## Public session creation gate

Public creation is fail-closed. The Worker returns `503 session_creation_disabled` unless `SESSION_CREATE_ENABLED = "true"` is explicitly configured. Keep it false until the website has verified user identity and an abuse-control challenge or equivalent server-side admission control. CORS is not authentication and must not be used as the admission boundary.

The separate test-seed route is also fail-closed. `SESSION_TEST_SEED_ENABLED` defaults to `false`; when temporarily enabled, only the pinned GitHub Actions Runner OIDC subject can create a test-only record. Test sessions carry `testOnly=true`, are idempotent per run/attempt, have a maximum 10-minute TTL, and can only be started through the guarded route. Disable the flag immediately after the live heartbeat test.

Runner OIDC claim and heartbeat routes remain independently available for integration verification while public creation is disabled.
