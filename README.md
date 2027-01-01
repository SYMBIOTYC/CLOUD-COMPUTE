# CLOUD-COMPUTE

Control-plane contracts and scheduling for Symbiotyc Compute Federation.

## Execution classes
- **Linux CI:** ephemeral GitHub-hosted Ubuntu 24.04 runners for repository checks.
- **Ubuntu Desktop Sessions:** short-lived Ubuntu 24.04 XFCE + headed Chromium sessions dispatched through the browser-session broker. This is a GitHub-hosted desktop job, not a customer self-hosted runner.
- **CPU workers:** separately managed compute workers with explicit capabilities, capacity, leases, isolation, and provenance.
- **VPS:** persistent Ubuntu/Debian hosts for approved edge services. Public pull-request jobs must never run on these hosts.

## Security and delivery
Use least-privilege GitHub Actions permissions. Cloud access must use short-lived OIDC federation with repository and protected-ref restrictions; do not store service-account keys. Validate job payloads, enforce limits and idempotency, and record immutable execution receipts and artifact checksums.

This repository describes architecture and bootstrap contracts. A README or workflow does not prove that a registry, dispatcher, cloud trust, or persistent worker is deployed. Require successful run/deployment evidence before marking a phase complete.

## Documentation
- [Architecture and acceptance](docs/architecture-and-acceptance.md)
- [Production Worker Registry enrollment gate](docs/production-worker-enrollment.md) — OIDC registration preconditions, one-time credential handling and acceptance sequence.
- [Browser Session Broker API and deployment gates](docs/browser-session-broker.md)
- [Ubuntu Browser Desktop Sessions](docs/ubuntu-browser-desktop-sessions.md)

## Canonical Ubuntu Desktop Runner

- [SYMBIOTYC/UBUNTU-RUNNER](https://github.com/SYMBIOTYC/UBUNTU-RUNNER) is the organization-owned, non-fork repository for the canonical Ubuntu 24.04 XFCE + Chromium Runner.
- [Main desktop workflow](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/blob/main/.github/workflows/linux-browser-desktop.yml) — five-minute Broker queue polling, OIDC claim/heartbeat and bounded desktop lifecycle.
- [PR smoke workflow](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/blob/main/.github/workflows/linux-browser-desktop-pr.yml) — no OIDC permission; validates XFCE, Chromium and loopback-only VNC/noVNC.
- The older `.github/workflows/ubuntu-browser-desktop.yml` in this repository is a staging/legacy template, not the Broker's trusted Runner identity.

## Bootstrap CI status

The Ubuntu 24.04 workflow validates the repository baseline and emits a short-lived CI execution receipt. A passing hosted CI run proves only that repository validation executed; it does not prove that a Worker Registry, dispatcher, cloud trust, or persistent compute worker is deployed.

## SYMBIOTYC Cloud — Documentation & Integration

### Canonical Documentation
- [Public API Wiki](https://github.com/SpineAnimator/CLOUD)
- [Public Site](https://symbiotyc.github.io/CLOUD/) — target URL; live publication not verified

### Component Documentation
- Sector: Compute Infrastructure / Scheduler
- [Component implementation](https://github.com/SYMBIOTYC/CLOUD-COMPUTE)

### Ownership
- Platform architecture: SYMBIOTYC Cloud architecture documentation
- Public API contracts and catalogs: SpineAnimator/CLOUD
- Component implementation: this repository
- Cross-project inventory and relationships: SYMBIOTYC/Ecosystem-Registry

## Browser Session Broker

The browser-session broker is deployed at `https://symbiotyc-browser-session-broker.vladyslavchaplygin.workers.dev` and uses its own SQLite-backed `BrowserSessionStore` Durable Object namespace. Its OIDC trust is pinned to `SYMBIOTYC/UBUNTU-RUNNER`, repository ID `1520372582`, and the exact `linux-browser-desktop.yml@refs/heads/main` workflow reference. The new Runner's OIDC claim, CORS checks and public-create gate passed; first scheduled run is still pending. Public session creation and the temporary OIDC test-seed gate remain disabled. See [API contract, deployment and verification status](docs/browser-session-broker.md).

## Worker Registry implementation

The additive D1 schema and lease lifecycle migration are deployed to the existing Cloudflare D1 control-state database. Cloudflare Access protects the Worker hostname; only registry paths are Access-bypassed and remain protected by GitHub Actions OIDC or worker credentials. Worker version 13 is active.

See [architecture and acceptance evidence](docs/architecture-and-acceptance.md).

## Worker credentials

[Migration 0002](migrations/0002_worker_credentials.sql) adds per-worker credential storage with SHA-256 hashes only, scoped JSON and one active credential per worker. OIDC-protected registration issues a 256-bit `swk_` credential once; only its SHA-256 hash is persisted, and the credential expires after 30 days. Worker-token-authenticated heartbeat updates the registry. OIDC-protected `drain` preserves heartbeat access, while `revoke` disables the worker and revokes all active credentials. No production worker credential has been issued because no real worker has yet been enrolled. The active Worker now includes the registration and heartbeat routes.

## Worker Lease Lifecycle

The source-controlled Control Plane includes OIDC-admin-protected lease create, renew, release and read routes, generation fencing, concurrency checks, and atomic lease expiry/revocation audit transitions. Migration 0004 and SQLite SQL-level regression tests are source-controlled. **Migration 0004 is applied to production D1 and Worker version 11 is active.** The GitHub OIDC read-only registry probe passed in runs [53116511969](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116511969) and [53116556784](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53116556784); registry response was valid with zero enrolled workers. End-to-end lease transitions still require a real enrolled worker. See [lease lifecycle acceptance evidence](docs/architecture-and-acceptance.md#worker-lease-lifecycle--source-implementation-status-2026-12-22).


### Canonical Runner onboarding evidence (2027-01-01)

- [Organization Runner desktop smoke #53120393660](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53120393660) — passed lifecycle tests, XFCE, Chromium, screenshots and loopback-only VNC/noVNC.
- [No-OIDC PR smoke #53120393665](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53120393665) — passed.
- [Broker OIDC/CORS/create-gate + desktop check #53120545622](https://github.com/SYMBIOTYC/UBUNTU-RUNNER/actions/runs/53120545622) — full run passed: OIDC claim, CORS allow/deny, public-create-disabled gate, Chromium and loopback VNC/noVNC.
- A first actual `schedule` event is still required before the five-minute cadence is considered operational.

### Latest desktop smoke evidence (2026-12-31)

- [Ubuntu Browser Desktop PR Smoke #9](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53013828849) — passed all six desktop steps.
- Artifact: `ubuntu-browser-desktop-pr-evidence`, ID `18350292036`, SHA-256 `6d5e3b834e5c7d86ea62e3cbfc1799b154f7b19661af34e696f95e101e5ffa8a`.
- Evidence contains Chromium and desktop screenshots plus Xvfb, XFCE, x11vnc and websockify logs.

This is a no-OIDC PR smoke workflow. It does not prove a live broker, OIDC heartbeat, public viewer or production tenant service.


## Persistent Ubuntu host continuity (UBUNTU-TIME)

The five-minute Browser Session Broker workflow above is an **ephemeral disposable desktop job**. It must not be treated as a user's persistent Ubuntu server or as the host for user integrations.

Persistent Ubuntu hosts use the separate [SYMBIOTYC/UBUNTU-TIME](https://github.com/SYMBIOTYC/UBUNTU-TIME) agent and the Cloud-Compute Worker Registry:
- Host heartbeat every 30 seconds; host-presence lease TTL 120 seconds.
- Host ID, boot ID and monotonic sequence are tied to the enrolled Worker Registry identity.
- The host agent rotates its own 30-day Worker credential at 20 days, staging a replacement and activating it on the next successful heartbeat.
- Host lease expiry blocks new compute assignments only. It does not stop the Ubuntu OS, desktop, browser, user services or integrations.
- GitHub-hosted Runner A/B/C rotation is independent of the persistent host and must not change its host ID, disks, processes, Tunnel or user connections.

The additive Worker Registry API/schema merged in [PR #40](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/40) as `149c8d5a157eb5587fac1598474584a5ed565700`. Production D1 migration `0005_worker_host_heartbeat_lease` is applied and Cloudflare Worker version 13 is deployed. [Production E2E #53126100175](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53126100175) passed host registration, heartbeat TTL, sequence fencing and credential rotation. Only revoked synthetic E2E probe rows remain (2 workers, 3 inactive credentials, 0 leases); there is no active real Ubuntu host credential or lease. Worker v13 also exposes ACTIVE/EXPIRED/NOT_SEEN host presence, lease seconds and health in the OIDC-admin inventory response. See the [UBUNTU-TIME continuity architecture](https://github.com/SYMBIOTYC/UBUNTU-TIME/blob/main/docs/session-continuity-architecture.md).

Do not reuse the ephemeral Browser Session Broker, the Windows GROUP lease contract, or the disposable Runner's OIDC identity for the host agent.


### Host presence inventory release (2027-01-01)

- [PR #43](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/43) merged; inventory API reports host presence, remaining lease seconds, boot ID, sequence, agent version and parsed health.
- Cloudflare `symbiotyc-cloud-control-plane` Worker v13 is deployed at 100%, with existing OIDC and D1 bindings preserved.
- Latest production OIDC probe validates the worker inventory shape and credential redaction.

### Host-agent bootstrap and API contract (2027-01-01)

The persistent Ubuntu host's authoritative client/API contract and installation procedure now live in [SYMBIOTYC/UBUNTU-TIME](https://github.com/SYMBIOTYC/UBUNTU-TIME):

- [Host agent ↔ Worker Registry API contract](https://github.com/SYMBIOTYC/UBUNTU-TIME/blob/main/docs/host-agent-contract.md) documents OIDC-protected one-time registration, the exact heartbeat schema, 120-second presence TTL, monotonic sequence fencing, and staged credential rotation.
- [Secure host-agent installation](https://github.com/SYMBIOTYC/UBUNTU-TIME/blob/main/docs/host-agent-installation.md) documents the Ubuntu Server 24.04 installer, Node.js 22+, secure config/token handoff and service verification.
- [Node.js 22 prerequisite bootstrap](https://github.com/SYMBIOTYC/UBUNTU-TIME/blob/main/scripts/install-nodejs-22.sh) installs the runtime from a fingerprint-pinned, repository-scoped APT source without a full system upgrade.
- [Installer source](https://github.com/SYMBIOTYC/UBUNTU-TIME/blob/main/scripts/install-host-agent.sh) validates the registered host identity and credential before enabling only `ubuntu-time-agent.service`.
- Worker identity grammar is shared by both sides: 3–128 characters, alphanumeric first, then alphanumeric, dot, underscore, hyphen or colon.

Registration remains a deliberate OIDC-admin bootstrap operation at `POST /v1/registry/workers/register`; the returned `swk_` credential must be transferred directly to the enrolled host over an authorized encrypted channel. The host agent uses that credential only for heartbeat and self-service credential rotation. Do not issue a new worker credential on routine Runner jobs or publish it in logs, artifacts, summaries or repository secrets.

The persistent host is still **not enrolled**. Registry production E2E proves the API contract with synthetic workers; it is not evidence of a live Ubuntu host or heartbeat. The host install, Tunnel activation and desktop reconnect acceptance gates remain open until a real persistent Ubuntu Server 24.04 machine is securely enrolled and observed.
