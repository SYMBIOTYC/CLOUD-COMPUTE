# Browser Session Broker

## Scope

A separate Cloudflare Worker for short-lived Ubuntu desktop sessions. It does not modify the deployed compute Control Plane or RemoteView Workers.

## API contract

- `POST /v1/browser-sessions` — enqueue a session. Requires a valid Cloudflare Access user JWT and accepts exactly `ttlSeconds` (60–21,600) and a UUID `idempotencyKey`. It remains disabled unless both production feature gates are explicitly enabled.
- `POST /v1/browser-sessions/claim` — the canonical Runner claims the oldest queued session using GitHub Actions OIDC.
- `POST /v1/browser-sessions/tunnel-token` — returns the Cloudflare Tunnel credential only to the canonical Runner workflow, using a separate OIDC audience, immutable repository ID/subject, exact workflow ref and `workflow_dispatch` event. The response is `no-store`; the credential is held only as a Cloudflare Worker secret.
- `POST /v1/browser-sessions/test-seed` — creates a marked, starting-state test session for one workflow run attempt. Requires the pinned Runner OIDC identity and `SESSION_TEST_SEED_ENABLED=true`; this flag is disabled in production.
- `GET /v1/browser-sessions/{id}` — read one session using its unguessable UUID capability.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner lifecycle update authenticated with GitHub Actions OIDC.
- `POST /v1/browser-sessions/{id}/stop` — records a stop request using the UUID capability. Cancelling the GitHub Actions run and stopping the desktop process remain follow-up work.

The session UUID is a bearer capability for status/stop operations. Keep it private and do not place it in public logs or analytics.

## Authorized CI/CD orchestrator

The master orchestrator is `vladleopold/ci-cd`. Its manual workflow `ubuntu-browser-session.yml` obtains a GitHub Actions OIDC token with audience `symbiotyc-browser-session-broker` and calls:

- `POST /v1/browser-sessions/controller-create` — creates a queued session. The orchestrator calls this route through `https://symbiotyc-browser-session-broker.vladyslavchaplygin.workers.dev`, because the custom `api.symbiotyc.net` hostname is gated by Cloudflare Access. The Worker accepts only the exact `workflow_dispatch` OIDC identity pinned below; `workers.dev` is not an authentication boundary.
- The orchestrator then creates a short-lived GitHub App installation token scoped to `SYMBIOTYC/UBUNTU-RUNNER` and `Actions: write`, and dispatches the canonical Runner without sending a session UUID in the dispatch payload.
- The Runner uses its independent OIDC identity to claim the oldest queued session and to send heartbeats. The App token never leaves the orchestrator.

The controller identity is pinned to repository ID `1309750444`, repository `vladleopold/ci-cd`, branch `refs/heads/main`, workflow ref `vladleopold/ci-cd/.github/workflows/ubuntu-browser-session.yml@refs/heads/main`, exact default subject `repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main`, audience `symbiotyc-browser-session-broker`, and event `workflow_dispatch` only. The verifier also checks the numeric `repository_id` claim. The existing Runner pin remains separate and unchanged.

## Session lifetime

The Broker and Durable Object accept at most 21,600 seconds (six hours). A newly queued request has a 15-minute queue deadline; its requested TTL begins when the Runner atomically claims it. The Runner job timeout is 360 minutes. The controller defaults to a six-hour session; one hour remains selectable.

The six-hour limit does not alter the public admission gates. The human Access-gated `POST /v1/browser-sessions` endpoint remains disabled unless both production flags are explicitly enabled. A controller token is not a human identity and does not enable public creation.

## Canonical Runner identity

The canonical Runner is the organization-owned, non-fork repository [`SYMBIOTYC/UBUNTU-RUNNER`](https://github.com/SYMBIOTYC/UBUNTU-RUNNER). `vladleopold/ci-cd` is the master session orchestrator. Its OIDC trust is separate from the Runner identity and does not replace the Runner's claim/heartbeat identity.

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

The deployed Worker verifies GitHub's OIDC signature against GitHub JWKS and pins issuer, audience, repository, immutable subject, numeric repository ID, branch, workflow ref, event type and token lifetime. The tunnel-token audience is separate (`symbiotyc-desktop-tunnel-token`) and permits only `workflow_dispatch`. No static bearer token, PAT, Cloudflare Tunnel token or GitHub dispatch token is stored in the Runner repository.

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

The Runner reads `SESSION_BROKER_URL` from the repository variable when present and otherwise uses `https://symbiotyc-browser-session-broker.vladyslavchaplygin.workers.dev`. The CI/CD orchestrator uses the same workers.dev host for its OIDC-only controller route. The canonical website-facing API hostname is `https://api.symbiotyc.net`; it is attached to the same Worker as a custom domain and remains gated by Cloudflare Access. These URLs are public configuration, not secrets.

## User admission and access boundary

The server-side admission path is implemented in `broker.mjs` and `cloudflare-access.mjs`. Browser requests to `POST /v1/browser-sessions` must carry the `Cf-Access-Jwt-Assertion` header injected by Cloudflare Access. The Worker independently validates the RS256 signature against the team's Access JWKS and checks the exact issuer, app audience, token time claims, non-empty `sub`, and valid `email`. User-supplied email headers, CORS origin, client IP and unsigned JWT claims are not accepted as user identity.

The Worker stores only `SHA-256("cloudflare-access:" + sub)` as `userKey`; raw email and subject are not written into session records. The `userKey` is used for per-user quotas and scopes the idempotency record, so one user cannot reuse another user's idempotency key to retrieve their session.

### Cloudflare Access configuration

A dedicated Access application is provisioned for the exact path `api.symbiotyc.net/v1/browser-sessions`:

- Access application ID: `19ef8727-0947-4644-8e41-046eea9dbc64`.
- Access team domain: `https://falling-mountain-3235.cloudflareaccess.com`.
- JWT audience: `0820e70ccf510a3da64a731da921f67e91496bcdb083b83b7084435c3dac69ee`.
- Identity provider: the account's Cloudflare Account login, restricted to account members.
- Access policy: allow only the explicitly approved account identity; it is not an Everyone policy.
- Session duration: 1 hour. The Access cookie is HttpOnly, `SameSite=None`, and scoped to `/v1/browser-sessions`.
- `options_preflight_bypass=true`: unauthenticated OPTIONS preflight requests reach the Worker. The Worker itself validates the exact origin allowlist and returns credentialed CORS headers.

The Access application is path-scoped. Do not replace it with the Worker-level Protect this Worker setting: that would also protect the Runner's `/claim` and heartbeat routes and interfere with its pinned GitHub Actions OIDC requests. Cloudflare supports hostname/path-scoped Access applications; see the [Workers Access configuration](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).

The Worker independently validates the `Cf-Access-Jwt-Assertion` header injected by Access. It verifies the RS256 signature against the team's Access JWKS, exact issuer and audience, token time claims, non-empty `sub`, and valid `email`. The Worker stores only a SHA-256 hash of the stable subject for quotas; raw email and subject are not written into session records. The hash is not returned in browser create/status responses or sent to the Runner.

The login/bootstrap endpoint is `GET https://api.symbiotyc.net/v1/browser-sessions`. Open it as a top-level browser navigation to complete Access login; it returns `{ok:true, authenticated:true}` only after validating the Access assertion and creates no session. Then the website can call:

```js
const response = await fetch("https://api.symbiotyc.net/v1/browser-sessions", {
  method: "POST",
  credentials: "include",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    ttlSeconds: 900,
    idempotencyKey: crypto.randomUUID(),
  }),
});
```

The site origin must be included exactly in `SESSION_CORS_ORIGINS`; `https://symbiotyc.net` is included, along with the existing GitHub Pages origins. The `symbiotyc.net` website and `api.symbiotyc.net` are same-site, which avoids depending on third-party cookies for the primary domain. GitHub Pages origins are cross-site; browser privacy settings may block third-party Access cookies, so the primary website should use the custom API hostname. Cloudflare documents the credentialed-fetch requirement and the fact that browsers omit cookies on OPTIONS preflight: [Access CORS guidance](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/cors/).

Before enabling creation, test the real Access login from `https://symbiotyc.net`, a successful authenticated POST, a missing-token rejection, a wrong-audience rejection, and an unapproved-origin rejection. Do not enable either production creation gate during these tests.

### Admission limits

- TTL: 60–21,600 seconds (up to six hours); request body rejects all unknown fields.
- Maximum two non-terminal sessions per authenticated user (`queued`, `starting`, `running`, or `stopping`).
- Maximum five accepted creates per 15 minutes per authenticated user.
- Maximum five queued sessions globally.
- Maximum five accepted create requests per 15-minute window per Cloudflare client IP.
- Both `sub` and client IP are SHA-256 hashed before persistence; raw identity and address are not stored.
- Idempotency keys are scoped by user and the same user's retries reuse the original session record.

The global queue and IP rate controls remain in the Durable Object transaction. Per-user session/rate counters are evaluated and updated in the same transaction as session creation, so parallel requests cannot race past the limits.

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
- `SESSION_ADMISSION_ENABLED=false`
- `SESSION_TEST_SEED_ENABLED=false`
- `SESSION_ACCESS_TEAM_DOMAIN=https://falling-mountain-3235.cloudflareaccess.com`
- `SESSION_ACCESS_AUDIENCE` is pinned to the provisioned path-scoped Access application.
- Existing `BrowserSessionStore` Durable Object binding unchanged.

The current Runner binds x11vnc and noVNC to loopback only. Do not expose either through a public tunnel. Public remote viewing requires an authenticated RFB-to-WebSocket transport and Cloudflare Access protection.

Before broader rollout, test the real browser login/CORS flow, implement run cancellation and active desktop teardown on stop, reclaim abandoned `starting` sessions, and complete website-to-runner lifecycle E2E. Keep both creation gates disabled until these checks pass.

## Public session creation gate

Public creation is fail-closed. The Worker returns `503 session_creation_disabled` unless both `SESSION_CREATE_ENABLED = "true"` and `SESSION_ADMISSION_ENABLED = "true"` are explicitly configured. Even with both flags set, a valid signed Cloudflare Access user JWT is mandatory; missing or invalid identity returns `401`. CORS is not authentication and must not be used as the admission boundary. The source currently sets both flags to `false`; the Access app and custom API hostname do not enable session creation. No production creation flag has been changed.

The separate test-seed route is also fail-closed. `SESSION_TEST_SEED_ENABLED` defaults to `false`; when temporarily enabled, only the canonical Runner OIDC subject can create a test-only record. Test sessions carry `testOnly=true`, are idempotent per run/attempt, have a maximum 10-minute TTL, and can only be started through the guarded route. Disable the flag immediately after a live heartbeat test.

## Separate Control Plane OIDC probe

The read-only Control Plane OIDC probe is independent of the Browser Session Broker. Its simplified workflow successfully obtained a JWT and read the Worker Registry in runs [`53116511969`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116511969) and [`53116619296`](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116619296). The response was valid with `worker_count=0`; no organization membership, organization Actions policy or Cloudflare trust changes were required.


## Live CI/CD launch verification — 2027-01-02

- Broker production version: `11` (`3933ad1f-f926-4bf0-a544-2d9bdd759449`).
- Broker production deployment: `3869fd72-bce4-40bc-88d9-2c9e085748b8` (100% traffic).
- Orchestrator run: [`vladleopold/ci-cd` run 53282707384](https://github.com/vladleopold/ci-cd/actions/runs/53282707384) — completed successfully.
- Canonical Runner run: [`SYMBIOTYC/UBUNTU-RUNNER` run 53282726544](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53282726544) — dispatched by the GitHub App and currently running.
- Runner successfully claimed the queued session and sent the `running` heartbeat. Xvfb/XFCE, loopback-only x11vnc/noVNC and Chromium startup steps passed; the browser lifecycle step remains active until session stop/expiry.
- GitHub App installation uses `Actions: write` and `Metadata: read`; the workflow requests a short-lived installation token scoped to repository `SYMBIOTYC/UBUNTU-RUNNER`. The token is not passed to the Runner.
- The controller calls the Worker through its workers.dev hostname because `api.symbiotyc.net` is gated by Cloudflare Access. A request without GitHub OIDC to the controller endpoint returns `401 unauthorized_controller`. Public human session creation remains `503 session_creation_disabled`; the custom API hostname continues to redirect unauthenticated users to Access.

### Desktop exposure boundary

The Runner starts x11vnc with `-localhost` and websockify bound to `127.0.0.1:6080`. The public host is not a raw VNC listener: a remote-managed Cloudflare Tunnel named `ubuntu-time-desktop` routes `desktop.symbiotyc.net` to `http://127.0.0.1:6080`, and the tunnel origin requires Cloudflare Access. A proxied DNS CNAME points the host to the tunnel. The Access application `SYMBIOTYC Ubuntu Remote Desktop` allows only the designated account owner and has a 12-hour Access session.

The credential delivery path is separate from the human Access policy. The deployed Broker exposes `POST /v1/browser-sessions/tunnel-token`, which verifies GitHub's signed OIDC token against the dedicated audience `symbiotyc-desktop-tunnel-token`, canonical Runner repository ID `1520372582`, immutable subject, branch, exact workflow ref and `workflow_dispatch` event. It returns the Cloudflare Tunnel token from the `DESKTOP_TUNNEL_TOKEN` Worker secret only after verification. The Runner retrieves it over HTTPS, masks it, starts `cloudflared` with the token in its environment, waits for the local connector readiness endpoint and stops the connector on job completion. The token is not a workflow input, repository secret, process argument or printed output.

**Live deployment — 2027-01-02**

- Broker version 13 (`2006f33b-62c2-4d73-ad18-3ab21df15c7b`) is deployed at 100% traffic; the version carries the new secret binding and retains the existing `BrowserSessionStore` namespace `2ff836066a7842d3a714cf7c43b10b18`.
- The source version is commit `8328cfdc7d47c255704cefa997a07882a99bbe15`.
- The Tunnel token endpoint returns `401 unauthorized_tunnel_request` without OIDC. Public human session creation remains disabled and returns `503 session_creation_disabled`.
- Orchestrator run [`vladleopold/ci-cd` #53285786380](https://github.com/vladleopold/ci-cd/actions/runs/53285786380) completed successfully and dispatched the canonical Runner.
- Runner run [`SYMBIOTYC/UBUNTU-RUNNER` #53285797785](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53285797785) claimed a six-hour session. Desktop/VNC installation, Chromium installation, virtual desktop startup, Cloudflare Tunnel installation, OIDC token retrieval, Tunnel connection and Broker running-heartbeat steps passed. The Chromium lifecycle step is active.
- Cloudflare Tunnel `ubuntu-time-desktop` (`cd8976fa-3b65-4adc-aafd-19a75adee20a`) has one live connector. The proxied DNS CNAME `desktop.symbiotyc.net` points to that tunnel.
- The Access app `SYMBIOTYC Ubuntu Remote Desktop` applies the owner-only Allow policy. An external unauthenticated request to the viewer received HTTP 302 to the Cloudflare Access login endpoint. No raw VNC port is exposed publicly.

The viewer URL is `https://desktop.symbiotyc.net/vnc.html?autoconnect=true&resize=remote`. Open it in a browser and complete Cloudflare Access login. The Access challenge and live Tunnel connector are verified; a signed-in interactive noVNC session still needs confirmation in the user's browser.

The pre-existing Runner run `53282726544` started before tunnel integration was added and remains loopback-only. The new run `53285797785` is the viewer-enabled session.
