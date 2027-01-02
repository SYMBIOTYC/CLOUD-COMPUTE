# Browser Session Broker

## Scope

A separate Cloudflare Worker for short-lived Ubuntu desktop sessions. It does not modify the deployed compute Control Plane or RemoteView Workers.

## API contract

- `POST /v1/browser-sessions/controller` — enqueue a session from the trusted `vladleopold/ci-cd` controller using its own exact GitHub OIDC identity; disabled until the controller identity is configured in the deployed Worker.\n- `POST /v1/browser-sessions` — public website enqueue route; remains disabled until website identity and admission controls are ready. Both create routes accept exactly `ttlSeconds` (60–3600) and a UUID `idempotencyKey`.
- `POST /v1/browser-sessions/claim` — the canonical Runner claims the oldest queued session using GitHub Actions OIDC.
- `POST /v1/browser-sessions/test-seed` — creates a marked, starting-state test session for one workflow run attempt. Requires the pinned Runner OIDC identity and `SESSION_TEST_SEED_ENABLED=true`; this flag is disabled in production.
- `GET /v1/browser-sessions/{id}` — read one session using its unguessable UUID capability.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner lifecycle update authenticated with GitHub Actions OIDC.
- `POST /v1/browser-sessions/{id}/stop` — records a stop request using the UUID capability. Cancelling the GitHub Actions run and stopping the desktop process remain follow-up work.

The session UUID is a bearer capability for status/stop operations. Keep it private and do not place it in public logs or analytics.

## Canonical Runner identity

The architecture has two distinct GitHub principals: `vladleopold/ci-cd` is the master session controller, while `SYMBIOTYC/UBUNTU-RUNNER` is the desktop executor. They must never share an OIDC identity or workflow allowlist.

- Repository ID: `1520372582`
- Organization ID: `312847722`
- Workflow: `.github/workflows/linux-browser-desktop.yml`
- Ref: `refs/heads/main`
- OIDC audience: `symbiotyc-browser-session-broker`
- Immutable subject:

```
repo:SYMBIOTYC@312847722/UBUNTU-RUNNER@1520372582:ref:refs/heads/main
```

- Exact workflow ref:

```
SYMBIOTYC/UBUNTU-RUNNER/.github/workflows/linux-browser-desktop.yml@refs/heads/main
```

The deployed Worker verifies GitHub's OIDC signature against GitHub JWKS and pins issuer, audience, repository, immutable subject, branch, workflow ref, event type and token lifetime. No static bearer token, PAT or GitHub dispatch token is stored in the Runner repository.

## CI/CD controller identity

- Repository: `vladleopold/ci-cd`
- Workflow: `.github/workflows/browser-session-controller.yml`
- Ref: `refs/heads/main`
- Audience: `symbiotyc-browser-session-controller`
- Immutable subject: `repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main`
- Exact workflow ref: `vladleopold/ci-cd/.github/workflows/browser-session-controller.yml@refs/heads/main`
- API: `POST /v1/browser-sessions/controller`

The controller route has an independent feature flag, `SESSION_CONTROLLER_CREATE_ENABLED`, and independent OIDC environment variables. It does not weaken or replace the Runner identity. The workflow currently enqueues a session; the Runner's scheduled claim remains the executor hand-off. Immediate dispatch is not yet implemented because no GitHub App installation credential is configured for cross-repository workflow dispatch. Do not describe the current queue hand-off as instant.

## Current integration verification

The new Runner's push-triggered verification is [run `53120545622`](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53120545622).

Verified steps:
- Node lifecycle policy tests passed.
- OIDC-authenticated `POST /claim` passed against the deployed Broker.
- Broker heartbeat OIDC, CORS allow/deny checks and public creation gate verification passed.
- The public create endpoint continues to return `503 session_creation_disabled`.
- The test-seed flag remains disabled; this verification did not create a test session.
- The same run completed the full desktop path: desktop/VNC install, headed Chromium, screenshot capture, and loopback-only listener checks all passed. Overall run conclusion: success.

The preceding full desktop smoke run [`53120393660`](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53120393660) passed: XFCE/Xvfb started, Chromium opened, screenshots were captured, and VNC/noVNC listeners were verified as loopback-only. A separate no-OIDC PR smoke run [`53120393665`](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53120393665) passed.

The earlier lifecycle E2E run [`53115096857`](https://github.com/vladleopold/ci-cd/actions/runs/53115096857) remains historical evidence for the Broker's test-seed/heartbeat lifecycle, executed before the migration to the organization-owned Runner identity.

## Runner schedule

- Canonical workflow: [`SYMBIOTYC/UBUNTU-RUNNER/.github/workflows/linux-browser-desktop.yml`](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/blob/main/.github/workflows/linux-browser-desktop.yml)
- Repository visibility: public; `fork=false`.
- Default branch: `main`.
- Cron: `4-59/5 * * * *` (every five minutes, offset from minute zero).
- The workflow is present on the default branch. The first real `event=schedule` run is still required before the cadence can be marked operational.
- GitHub documents that scheduled runs may be delayed or dropped during high load and that schedules execute only from the default branch ([GitHub Actions event documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)). The repository is non-fork and the workflow is on `main`, but its first scheduled event has not yet been observed; do not promise a five-minute queue wait until the event appears.

The Runner reads `SESSION_BROKER_URL` from the repository variable when present and otherwise uses `https://symbiotyc-browser-session-broker.vladyslavchaplygin.workers.dev`. The URL is public configuration, not a secret.

## Queue and abuse controls

- Maximum five queued sessions at a time.
- Maximum five accepted creation requests per 15-minute window per Cloudflare client IP.
- The client IP is SHA-256 hashed before it is sent to the Durable Object; the raw address is not stored.
- Idempotency keys prevent duplicate session creation on client retries.
- TTL is limited to 60–3600 seconds.

This is a baseline abuse-control layer, not a complete identity or billing system. For a public multi-tenant service, add user identity, quotas and an edge-level rate-limit rule before broad rollout.

## Persistence

Session records and idempotency mappings are stored in one SQLite-backed Durable Object namespace, `BrowserSessionStore`. A single named registry object serializes writes; creation claims the idempotency key and inserts the session in one storage transaction.

The deployed binding remains namespace `2ff836066a7842d3a714cf7c43b10b18`. It was preserved during the OIDC identity migration; no existing production/staging database, KV namespace or RemoteView Worker was changed.

## Deployment and security status

The Broker Worker is deployed at `https://symbiotyc-browser-session-broker.vladyslavchaplygin.workers.dev`.

Verified deployed settings:
- `SESSION_GITHUB_REPOSITORY=SYMBIOTYC/UBUNTU-RUNNER`
- `SESSION_GITHUB_SUBJECT=repo:SYMBIOTYC@312847722/UBUNTU-RUNNER@1520372582:ref:refs/heads/main`
- `SESSION_GITHUB_WORKFLOW_REF=SYMBIOTYC/UBUNTU-RUNNER/.github/workflows/linux-browser-desktop.yml@refs/heads/main`
- `SESSION_CREATE_ENABLED=false`
- `SESSION_TEST_SEED_ENABLED=false`
- Existing `BrowserSessionStore` Durable Object binding unchanged.

The current Runner binds x11vnc and noVNC to loopback only. Do not expose either through a public tunnel. Public remote viewing requires an authenticated RFB-to-WebSocket transport and Cloudflare Access protection.

Before broad public rollout, implement run cancellation and active desktop teardown on stop, reclaim abandoned `starting` sessions, add user identity/quotas, and complete website-to-runner lifecycle E2E. Keep public creation disabled until server-side identity and anti-abuse admission are in place.

## Public session creation gate

Public creation is fail-closed. The Worker returns `503 session_creation_disabled` unless `SESSION_CREATE_ENABLED = "true"` is explicitly configured. Keep it false until the website has verified user identity and an abuse-control challenge or equivalent server-side admission control. CORS is not authentication and must not be used as the admission boundary.

The separate test-seed route is also fail-closed. `SESSION_TEST_SEED_ENABLED` defaults to `false`; when temporarily enabled, only the canonical Runner OIDC subject can create a test-only record. Test sessions carry `testOnly=true`, are idempotent per run/attempt, have a maximum 10-minute TTL, and can only be started through the guarded route. Disable the flag immediately after a live heartbeat test.

## Separate Control Plane OIDC probe

The read-only Control Plane OIDC probe is independent of the Browser Session Broker. Its simplified workflow successfully obtained a JWT and read the Worker Registry in runs [`53116511969`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116511969) and [`53116619296`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116619296). The response was valid with `worker_count=0`; no organization membership, organization Actions policy or Cloudflare trust changes were required.


## Controller rollout status

The source branch adds the controller-only OIDC endpoint, separate disabled identity configuration, and a manual workflow in `vladleopold/ci-cd`. Production remains fail-closed until the deployed Worker receives the controller identity bindings and `SESSION_CONTROLLER_CREATE_ENABLED=true` after the PR and OIDC probe pass. The existing Runner bindings and Durable Object namespace must remain unchanged.
