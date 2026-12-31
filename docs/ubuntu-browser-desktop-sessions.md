# Ubuntu Browser Desktop Sessions

## Product intent

Provide short-lived Ubuntu 24.04 desktop sessions with XFCE and headed Chromium, launched from the Symbiotyc Cloud website. A website request must create a tenant-scoped session lease, dispatch one allow-listed GitHub Actions workflow, show lifecycle state, and stop or expire the session.

## Repository boundary

- Prototype source: [vladleopold/ci-cd](https://github.com/vladleopold/ci-cd).
- Cloud control-plane implementation: this repository, `services/browser-session/`.
- Cloud session workflow: `.github/workflows/ubuntu-browser-desktop.yml`.
- Public platform contract: [SYMBIOTYC Cloud](https://github.com/SYMBIOTYC/SYMBIOTYC-CLOUD).
- SA product integration notes: [SA-Wiki](https://github.com/SpineAnimator/SA-wiki).

The dedicated repository `SYMBIOTYC/UBUNTU-RUNNER` has not been created. The available GitHub connector does not expose repository-creation/fork operations. This PR stages the runner workflow in CLOUD-COMPUTE without claiming that it is a separate repository. Once repository creation is available, move the workflow and runner documentation without changing the API contract.

## Runtime

- GitHub-hosted `ubuntu-24.04` ephemeral VM.
- Xvfb display `:99`, XFCE desktop, Playwright-managed headed Chromium.
- x11vnc/RFB on `127.0.0.1:5900`; noVNC/websockify on `127.0.0.1:6080`.
- Screenshot and diagnostic artifacts have one-day retention.
- Job hard limit: 360 minutes. The broker passes the absolute `expires_at` timestamp; Chromium remains open until that deadline, then the job exits. Requested session TTL must never exceed the actual remaining Actions job lifetime.

This is a GitHub-hosted desktop job, not a customer-owned self-hosted runner registered into a customer's repository. A customer self-hosted-runner product requires a separate JIT registration adapter, customer-authorized GitHub App installation, and one-job runner destruction.

## Session API and lifecycle

The existing broker exposes:

- `POST /v1/browser-sessions` — create with a 60–3600 second TTL and idempotency key.
- `GET /v1/browser-sessions/{id}` — status.
- `POST /v1/browser-sessions/{id}/heartbeat` — runner state, authenticated by GitHub OIDC.
- `POST /v1/browser-sessions/{id}/stop` — currently records a stop request; it does not yet cancel the Actions run.

The broker currently dispatches to `vladleopold/ci-cd`. This runner workflow is staged separately; changing the broker allow-list, OIDC repository/ref/workflow claims, and GitHub dispatch token scope is a required integration step before dispatching here.

## Multi-tenant website requirements

Before public launch:
1. Authenticate website users and bind every session to a tenant/user identity; never accept a client-supplied tenant ID as authority.
2. Replace the single administrative bearer endpoint with user-scoped authorization and service-to-service authentication.
3. Enforce per-user and per-tenant concurrency, TTL, daily usage, abuse limits and hard cost ceilings.
4. Use idempotent create, generation-fenced heartbeat, cancellation, expiry sweeper and append-only audit events.
5. Store no browser cookies, passwords, tunnel tokens or customer files in logs/artifacts.
6. Expose session status and viewer URLs only to the owning authorized user.

## Remote desktop security gate

The current VNC/noVNC listeners are loopback-only and the smoke VNC listener has no password. This is acceptable only inside the disposable job for local verification. **Do not publish or tunnel this endpoint.**

Production viewing requires an authenticated outbound transport and an Access-protected WebSocket/RFB gateway, with per-session short-lived credentials, origin checks, expiry, revocation and no public raw VNC port. The connected Cloudflare account has a workers.dev subdomain but no DNS zone; a custom hostname/Access application is not currently available from the inspected account state. No viewer endpoint is deployed.

## GitHub runner security

- PR smoke workflows must not receive `id-token: write`.
- Broker workflow dispatch must be fixed to one repository, workflow and protected ref; never accept workflow names, shell commands, URLs or runner labels from website input.
- OIDC validation must pin issuer, audience, repository, ref and workflow_ref.
- Use a GitHub App installation token or fine-grained token limited to the runner repository and workflow dispatch; keep it only as a Worker secret.
- Keep each customer session on a fresh GitHub-hosted VM. Do not share writable runner state between tenants.
- GitHub's documented recommendation is ephemeral/JIT runners for autoscaling; persistent shared self-hosted runners are not the target design.

## Acceptance gates

- [x] Ubuntu desktop + Chromium smoke test exists in the source prototype.
- [x] Broker has a SQLite-backed Durable Object store and CI-tested source.
- [ ] Separate Symbiotyc runner repository created.
- [ ] Broker dispatch points to the Symbiotyc runner workflow and its exact OIDC claims.
- [ ] User/tenant authentication, quotas, concurrency and cost policy implemented.
- [ ] Stop endpoint cancels the exact broker-recorded GitHub Actions run.
- [ ] Authenticated outbound viewer transport and Cloudflare Access protection deployed.
- [ ] Website create → launch → view → stop/expiry E2E test passes.
- [ ] Logs, screenshots, cleanup and tenant isolation reviewed.

A passing repository CI run is not evidence of a deployed broker, a live desktop viewer, a tenant-safe public service or available capacity.
