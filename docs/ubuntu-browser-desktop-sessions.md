# Ubuntu Browser Desktop Sessions

## Product intent

Provide short-lived Ubuntu 24.04 desktop sessions with XFCE and headed Chromium, launched from the Symbiotyc Cloud website. A website request is placed into the Broker's bounded session queue. The canonical Runner polls that queue on a five-minute schedule, claims one session with OIDC, reports lifecycle state and releases the desktop at stop/expiry.

## Repository boundary

- Canonical organization-owned Runner: [`SYMBIOTYC/UBUNTU-RUNNER`](https://github.com/SYMBIOTYC/UBUNTU-RUNNER).
- Historical prototype: [`vladleopold/ci-cd`](https://github.com/vladleopold/ci-cd); no longer trusted by the deployed Broker.
- Cloud control-plane implementation: this repository, `services/browser-session/`.
- Legacy/staging Cloud workflow: `.github/workflows/ubuntu-browser-desktop.yml`; it is not the canonical OIDC Runner.
- Public platform contract: [SYMBIOTYC Cloud](https://github.com/SYMBIOTYC/SYMBIOTYC-CLOUD).
- SA product integration notes: [SA-Wiki](https://github.com/SpineAnimator/SA-wiki).

The dedicated `SYMBIOTYC/UBUNTU-RUNNER` repository is created and contains the production-pinned Runner workflow, a separate PR smoke workflow without OIDC, lifecycle helper/tests and operator documentation.

## Runtime

- GitHub-hosted `ubuntu-24.04` ephemeral VM.
- Xvfb display `:99`, XFCE desktop and Playwright-managed headed Chromium.
- x11vnc/RFB on `127.0.0.1:5900`; noVNC/websockify on `127.0.0.1:6080`.
- Screenshots and diagnostic artifacts have three-day retention.
- Main desktop job hard limit: 60 minutes.

This is a GitHub-hosted desktop job, not a customer-owned self-hosted runner registered into a customer's repository. A customer self-hosted-runner product requires a separate JIT registration adapter, customer-authorized GitHub App installation, and one-job runner destruction.

## Session API and lifecycle

The deployed Broker exposes:

- `POST /v1/browser-sessions` — enqueue with a 60–3600 second TTL and idempotency key. Public creation remains disabled until website authentication and server-side admission controls exist.
- `POST /v1/browser-sessions/claim` — canonical Runner claims the oldest queued session via GitHub OIDC.
- `GET /v1/browser-sessions/{id}` — status.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner state, authenticated by GitHub OIDC.
- `POST /v1/browser-sessions/{id}/stop` — currently records a stop request; it does not yet cancel the exact Actions run.

The canonical OIDC identity is pinned to:
- Repository `SYMBIOTYC/UBUNTU-RUNNER`, repository ID `1520372582`.
- Workflow ref `SYMBIOTYC/UBUNTU-RUNNER/.github/workflows/linux-browser-desktop.yml@refs/heads/main`.
- Subject `repo:SYMBIOTYC@312847722/UBUNTU-RUNNER@1520372582:ref:refs/heads/main`.
- Audience `symbiotyc-browser-session-broker`.

The five-minute cron is `4-59/5 * * * *`. The workflow and OIDC claim integration are deployed and the push-triggered claim/CORS/public-create checks passed. The first real `schedule` run is still pending verification.

## Multi-tenant website requirements

Before public launch:
1. Authenticate website users and bind every session to a tenant/user identity; never accept a client-supplied tenant ID as authority.
2. Replace the public create gate with user-scoped authorization and a server-side admission decision.
3. Enforce per-user and per-tenant concurrency, TTL, daily usage, abuse limits and hard cost ceilings.
4. Use idempotent create, generation-fenced heartbeat, cancellation, expiry sweeper and append-only audit events.
5. Store no browser cookies, passwords, tunnel tokens or customer files in logs/artifacts.
6. Expose session status and viewer URLs only to the owning authorized user.

## Remote desktop security gate

The current VNC/noVNC listeners are loopback-only and the smoke VNC listener has no password. This is acceptable only inside the disposable job for local verification. **Do not publish or tunnel this endpoint.**

Production viewing requires an authenticated outbound transport and an Access-protected WebSocket/RFB gateway, with per-session short-lived credentials, origin checks, expiry, revocation and no public raw VNC port. No viewer endpoint is deployed.

## GitHub runner security

- PR smoke workflow has `contents: read` only and no OIDC permission.
- Main Runner uses `id-token: write` only for the pinned broker workflow.
- Broker trust pins issuer, audience, repository ID, immutable subject, branch and workflow_ref.
- No PAT, static Broker token or GitHub dispatch token is stored in the Runner repository.
- Keep each customer session on a fresh GitHub-hosted VM. Do not share writable runner state between tenants.
- Do not run untrusted PR code on persistent or shared self-hosted machines.

## Acceptance

- [x] Organization-owned, non-fork Runner repository created.
- [x] Desktop Runner workflow, lifecycle helper/tests and README committed.
- [x] Separate PR smoke workflow without OIDC.
- [x] Broker OIDC trust migrated to exact organization-owned repository identity.
- [x] New Runner OIDC claim, CORS allow/deny and public-create-disabled checks passed.
- [x] Push-triggered desktop smoke passed with Chromium and loopback-only VNC/noVNC.
- [ ] First scheduled `event=schedule` run observed.
- [ ] Five-minute queue polling cadence observed over multiple intervals.
- [ ] User/tenant authentication, quotas, concurrency and cost policy implemented.
- [ ] Stop endpoint cancels the exact broker-recorded GitHub Actions run.
- [ ] Authenticated outbound viewer transport and Cloudflare Access protection deployed.
- [ ] Website create → launch → view → stop/expiry E2E test passes.

A passing repository CI run is not evidence of a deployed public viewer, a tenant-safe public service or available capacity.


## Persistent Ubuntu host is a separate lifecycle

This page describes only short-lived GitHub-hosted Browser Session Broker jobs. It is not the lifecycle contract for a user's persistent Ubuntu server.

Persistent Ubuntu servers/desktops use [SYMBIOTYC/UBUNTU-TIME](https://github.com/SYMBIOTYC/UBUNTU-TIME) and the Cloud-Compute Worker Registry. The architecture is recorded in [UBUNTU-TIME Session Continuity](https://github.com/SYMBIOTYC/UBUNTU-TIME/blob/feature/ubuntu-time-host-agent/docs/session-continuity-architecture.md).

Important separation:
- Browser Session Broker claims and starts an ephemeral desktop job on GitHub-hosted ubuntu-24.04. A job ends and its VM is discarded.
- UBUNTU-TIME runs as a systemd service on a separately provisioned persistent Ubuntu host.
- UBUNTU-RUNNER remains disposable. Replacing it must not restart the host's desktop, browser, APIs, databases, containers, integrations or Cloudflare Tunnel.
- The host sends a 30-second heartbeat to Worker Registry. The production 120-second host-presence lease controls new compute admission only; it never shuts down or replaces the host.
- Host credential rotation is staged using the active worker credential and promoted by the next successful heartbeat.

Worker Registry host-presence support merged in [PR #40](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/40), D1 migration `0005_worker_host_heartbeat_lease` was applied, and Cloudflare Worker version 12 is deployed. [Production E2E #53126100175](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53126100175) passed the temporary probe lifecycle and its credentials were revoked. A real persistent Ubuntu host remains unenrolled; the desktop Tunnel and noVNC endpoint are staged but inactive.
