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

A real test-only session was exercised by Runner workflow run [53115096857](https://github.com/vladleopold/ci-cd/actions/runs/53115096857): the OIDC seed route created a session, the Runner sent two successful `running` heartbeats and one `stopped` heartbeat, read back `status=stopped` with `testOnly=true`, and completed the desktop/loopback-VNC checks. The temporary `SESSION_TEST_SEED_ENABLED` flag was returned to `false` immediately after seed creation; public `SESSION_CREATE_ENABLED` remained `false` throughout.

## Queue and abuse controls

- Maximum five queued sessions at a time.
- Maximum five accepted session-creation requests per 15-minute window per Cloudflare client IP.
- The client IP is SHA-256 hashed before it is sent to the Durable Object; the raw address is not stored.
- Idempotency keys prevent duplicate session creation on client retries.
- TTL is limited to 60–3600 seconds.

This is a baseline abuse-control layer, not a complete identity or billing system. For a public multi-tenant service, add user identity, quotas and an edge-level rate-limit rule before broad rollout.

## Runner behavior

The Runner workflow contains the five-minute cron expression `3-58/5 * * * *` on the default branch. The repository is a public fork (`vladleopold/ci-cd`, parent `zey-win/ci-cd`); GitHub documents that scheduled workflows are disabled by default when a public repository is forked. The cron expression was changed in commit `6eafef2fa9848eb43b7cec4b5064dcb878007592` to reactivate the schedule. After the cron reactivation commit, the workflow API reports `state=active`, but no `event=schedule` run had appeared in the latest run-history check at 2027-01-01 11:03 EET. This cadence remains unproven until a real scheduled run is recorded. Manual OIDC operation and the live session lifecycle remain verified.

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

## GitHub Actions verification

### Scheduled trigger

- Workflow: `vladleopold/ci-cd/.github/workflows/linux-browser-desktop.yml`
- State: `active`; default branch: `main`; cron: `3-58/5 * * * *`.
- The Runner repository is a public fork of `zey-win/ci-cd`. GitHub documents that scheduled workflows are disabled by default in public forks.
- Commit [`6eafef2`](https://github.com/vladleopold/ci-cd/commit/6eafef2fa9848eb43b7cec4b5064dcb878007592) changes the cron expression while preserving the five-minute interval, which is the documented reactivation path for a deactivated schedule.
- No `event=schedule` run was visible after the cron reactivation commit (latest check: 2027-01-01 11:08 EET), although the workflow API reports `state=active`. Do not treat the schedule as operational until a real event appears in the Actions run history.
- A temporary no-OIDC comparison probe was added to the non-fork `SYMBIOTYC/CLOUD-COMPUTE` repository with the same cron. Its `push` run passed ([run `53117100300`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53117100300)), but no `schedule` event appeared by 12 seconds after its first expected slot (`09:08 UTC`). The temporary workflow was deleted in commit `02aa9cdc019dbcdf5114634b7177b7e1acff6998`. This one-slot comparison is inconclusive because GitHub may delay or drop scheduled runs; it shows that a non-fork repository also did not produce an immediate event in that slot.
- GitHub may delay or drop scheduled runs under high load. Continue to distinguish the first successful trigger from sustained scheduling reliability.

### Control Plane OIDC probe

- Workflow: `SYMBIOTYC/CLOUD-COMPUTE/.github/workflows/control-plane-oidc-probe.yml`.
- The workflow was simplified by removing the job-level `if` and concurrency wrapper, while retaining `id-token: write` at both workflow and job levels.
- Probe runs [`53116511969`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116511969), [`53116556784`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116556784), [`53116575604`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116575604), and [`53116668567`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116668567) passed. Run `53116668567` is the ordinary Probe execution triggered by deleting the temporary minimal diagnostic workflow.
- A temporary minimal diagnostic workflow (`.github/workflows/control-plane-oidc-minimal-probe.yml`) independently verified that both `ACTIONS_ID_TOKEN_REQUEST_*` variables were injected and that GitHub issued a short-lived token: [run `53116575673`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116575673) passed. That temporary workflow was deleted in commit [`2576653`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/commit/25766534eef9b484709f6b79fd954998f35b633f).
- The successful probe decoded the configured issuer, audience `symbiotyc-cloud-control-plane`, immutable repository subject, `refs/heads/main`, and exact `control-plane-oidc-probe.yml` workflow ref. The Control Plane Worker accepted the token and returned a valid registry response (`worker_count=0`).
- The earlier missing-environment failures in runs `53114593668` and `53115354536` are no longer reproducible after the probe was simplified. This correlation does not establish the precise cause. No organization membership, organization Actions policy, or Cloudflare OIDC trust setting was changed; do not broaden the Worker trust policy as a workaround.

