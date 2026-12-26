# Compute Federation — verified bootstrap state

## Scope
This repository defines the shared compute control-plane contracts. It is not itself a deployed scheduler or worker registry.

## Current production acceptance — 2026-12-26

- Cloudflare Worker `symbiotyc-cloud-control-plane` version 11 is active at 100% traffic (deployment `d09b6429-331f-4d49-9edc-367f262e989c`).
- Production D1 migration `0004_worker_lease_lifecycle` is applied and recorded. The lifecycle columns and partial unique active-job index were verified; the production lease table remains empty.
- Cloudflare Access protects the Worker hostname for the owner identity. Only the explicit `/v1/registry/*` paths are public at the Access layer; admin routes verify short-lived GitHub Actions OIDC, while heartbeat verifies a per-worker credential. The dashboard and health path remain behind Access.
- Anonymous HTTP probes confirmed registry endpoints return application-level 401 without OIDC and `/health` returns Access `login_required`.
- The read-only GitHub Actions OIDC registry probe passed after the immutable GitHub subject format was added to the verifier (workflow run `52008037048`, successful rerun job `160803733911`).
- No production worker or worker credential has been registered. Therefore a real worker heartbeat and end-to-end lease create/renew/release/revoke cycle are still pending; source/SQLite tests and the OIDC read probe do not prove those flows.

## Execution classes
| Class | Runtime | Trust boundary | Current evidence |
|---|---|---|---|
| Repository CI | Ephemeral GitHub-hosted Ubuntu 24.04 | Untrusted PR code; read-only repository permission | Bootstrap workflow committed; run must be inspected |
| CPU worker | Separately provisioned Linux host | Registered identity, capability allowlist, capacity lease | Not yet provisioned |
| VPS/edge | Persistent Ubuntu/Debian host | Private service identity; never execute public PR code | Not yet provisioned |

## Contracts required before production dispatch
- Versioned JobIntent/TaskRequest schema with bounded payload size.
- Worker identity, capabilities, resource limits, lease expiry, heartbeat and draining lifecycle.
- Scheduler idempotency key and durable state transition log.
- TaskResult and immutable execution receipt.
- Artifact manifest with SHA-256, size, media type and provenance.
- OIDC trust constrained to exact repository, workflow/ref and protected environment.

## Security baseline
- CI has `contents: read` only.
- No self-hosted runner is used for pull requests.
- No long-lived cloud credential is stored in this public repository.
- OIDC permissions are not granted until a concrete cloud trust policy is deployed and tested.

## Acceptance gates
1. CI run succeeds and receipt artifact is downloadable.
2. Registry integration tests cover duplicate registration, expired leases and capability mismatch.
3. Dispatcher tests cover idempotent retries, cancellation and worker loss.
4. OIDC positive and negative tests prove repository/ref restrictions.
5. Persistent worker is registered and health-checked through the approved control plane.

A successful GitHub-hosted CI run proves repository CI only. It does not prove production compute capacity.

## Worker Registry schema — implementation evidence

The first additive D1 migration is implemented at `migrations/0001_worker_registry.sql` and tested by `tests/test_worker_registry_schema.py`.

It creates:
- `compute_workers`: identity, runtime, architecture, software version, bounded concurrency, state and heartbeat timestamps;
- `compute_worker_capabilities`: worker-to-capability relation;
- `compute_worker_leases`: job assignment lease with status, generation and time-window checks;
- `compute_worker_events`: append-only worker lifecycle journal;
- `compute_schema_migrations`: migration version ledger.

The migration was applied to the existing Cloudflare D1 database `symbiotyc-control-state` (EU jurisdiction), already bound to the deployed Control Plane. The migration ledger records `0001_worker_registry`. The operation was additive and did not modify existing application tables.

### Verification evidence
- GitHub Actions Linux CI run `47061850361` completed successfully.
- Eight Python/SQLite tests passed, including migration idempotency, worker/capability registration, invalid state and concurrency rejection, foreign-key enforcement, invalid lease window rejection, and append-only event behavior.
- Live D1 negative probes rejected invalid state, zero concurrency, orphan capability, orphan lease and invalid lease time window.
- Post-probe counts remained zero for workers, capabilities, leases and events; no synthetic worker or job was left in production data.

### Remaining F2 gap — updated 2026-12-26
The Control Plane and lease schema are deployed, and protected GitHub OIDC registry access is live. No real production worker is registered, so worker enrollment, heartbeat, and end-to-end lease transitions against a live worker remain unverified. Do not mark full F2 complete until those runtime flows and ACL/audit checks pass.

## Worker credential boundary — migration 0002

Migration `0002_worker_credentials.sql` adds `compute_worker_credentials`. It stores only a 64-character lowercase SHA-256 token hash, never the raw worker secret; scopes are validated JSON objects; foreign keys bind credentials to registered workers; a partial unique index permits only one active credential per worker, allowing explicit revoke-then-rotate.

The migration was applied to the same production D1 database and recorded in `compute_schema_migrations`. Live negative probes rejected a short hash and non-object scopes JSON; the credentials table remains empty. Linux CI run `47062306896` passed all 11 schema tests and emitted receipt artifact `15696659295`.

Migration `0003_worker_credential_expiry.sql` adds a 30-day credential expiry and lookup index. It was applied to production D1 on 2026-12-22 and verified in the migration ledger. The source now creates one-time `swk_` credentials during successful OIDC registration and authenticates heartbeat requests by SHA-256 token hash. No production credential has been issued.

## Authentication primitives and source-control baseline

The deployed Control Plane source was snapshotted into `services/control-plane/worker.mjs` before further changes. Two isolated security modules are now in source control:
- `services/control-plane/github-oidc.mjs`: validates RS256 GitHub Actions OIDC signatures and enforces exact issuer, audience, repository, protected ref, workflow reference, event type and token age.
- `services/worker-registry/auth.mjs`: generates 256-bit `swk_` worker credentials, stores SHA-256 hashes only, parses Bearer headers and verifies tokens with Web Crypto.

Linux CI run `47063037080` passed 11 schema tests, 5 worker-credential tests and 6 OIDC trust tests (22 total); receipt artifact `15697693610`.

PR #9 integrated the modules into the source-controlled Control Plane and was merged as `fed38fe7fba1ba36f39500f7b97a1cad845c095e`. The API source now implements OIDC-protected worker registration and inventory plus worker-token-authenticated heartbeat. The merge CI run `50958850983` completed successfully. The original deployment note above was superseded on 2026-12-26: the Worker is now deployed behind Cloudflare Access, and the read-only GitHub OIDC probe is configured. No production worker credential has been issued because no worker has yet been enrolled.



## Worker lifecycle administration — PR #13

PR #13 adds source-level, GitHub Actions OIDC-protected administration routes:
- `POST /v1/registry/workers/{workerId}/drain`: moves a non-revoked worker to `draining`, preserves its credential so the worker can continue heartbeating, and appends a `worker_draining` event.
- `POST /v1/registry/workers/{workerId}/revoke`: moves the worker to `revoked`, sets `revoked_at` on all active worker credentials, and appends a `worker_revoked` event.
- Unknown workers return 404; unauthenticated requests return 401; attempts to drain a revoked worker return 409. Repeated requests for an already completed transition are idempotent.
- Audit insertion is conditional on the worker-state update changing a row, preventing duplicate lifecycle events during concurrent requests. Event records remain protected by the existing append-only D1 triggers.

PR #13 CI evidence: Linux CI and Bootstrap CI passed on final PR head `d5b697810026e43b296bc02403c989834b4c421c`; post-merge CI also passed on `f8a432dcce822f9ceef3aca3ae056ecc05ddee27`. The API contract suite passed all 16 tests, including signed OIDC admin authorization and drain/revoke behavior.

This records the source-only state before the 2026-12-26 rollout. Secure Access ingress, OIDC trust bindings, D1 migration 0004 and Worker version 11 are now deployed. The remaining runtime gate is a real enrolled worker and its lifecycle transitions.


PR #15 adds three SQLite transaction-level regression tests using the same migrations and lifecycle SQL statements: drain preserves active credentials and emits only one event, revoke updates the worker and active credentials with an audit event, and a stale drain cannot overwrite a revoked worker or emit a false event. Both CI workflows passed on PR head `3657d90a0672897fef8db3fc60fd46a41c051bd7`; post-merge CI passed on `5889327a97e25fe26fa805496f4ac46d1713492d`. These tests validate SQLite statement semantics, not a live Cloudflare D1 endpoint.


## Worker Lease Lifecycle — source implementation status (2026-12-22)

The lease lifecycle contract was merged in PR #21 (commit d154f2dc769035b1e14fa8f3833e2a0c6fe90413). The source implementation and additive migration 0004 were merged in PR #25 (commit 7730fc0010c5edb5c2ee00f3a8f9d95b4464912e).

The source now contains OIDC-admin-protected lease create, renew, release and read routes. Create enforces worker readiness, concurrency and one active lease per job; renew/release require the matching generation; worker revoke expires overdue leases and revokes remaining active leases in the same D1 batch. Expiry/revocation audit events are correlated with per-operation UUID transition markers.

Verification:
- Linux CI and Bootstrap CI passed on the implementation PR.
- Migration tests verify additive columns, preservation of existing lease rows, and fail-fast rejection of duplicate active job IDs before schema alteration.
- PR #26 adds SQLite execution of the exact SQL strings embedded in the API source. It verifies create capacity/uniqueness guards, generation increment, renew/release updates, and worker-revoke expiry/revocation audit transitions. Both CI workflows passed.

**Deployment status — 2026-12-26:** migration 0004 is applied to production D1 and Worker version 11 is active behind Cloudflare Access. The GitHub OIDC registry read probe passes. Full F2 acceptance remains open until a real worker is enrolled and live heartbeat plus lease create/renew/release/revoke flows are exercised with ACL and audit verification.
