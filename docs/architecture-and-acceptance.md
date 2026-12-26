# Compute Federation — verified bootstrap state

## Authority boundary — read before deployment

This document records a separate, legacy Control Plane deployment (`symbiotyc-cloud-control-plane`, D1 `symbiotyc-control-state`). It is not the canonical federation Worker Registry. The authoritative federation control plane is [SYMBIOTYC/GROUP](https://github.com/SYMBIOTYC/GROUP), which owns worker identity/enrollment, heartbeat, scheduling, capacity reservation, dispatch coordination, and audit.

The legacy Worker v11 and its lease API remain isolated and have an empty registry. Their OIDC probe and migration status must not be interpreted as proof of GROUP worker enrollment or federation compute capacity. Do not enroll a production host in this legacy registry or enable a parallel scheduler. Canonical worker onboarding must follow GROUP's [Worker Identity and Enrollment Contract](https://github.com/SYMBIOTYC/GROUP/blob/main/docs/worker-identity-and-enrollment-contract.md) and its separate Provisioner/backup release gates.

## Scope
This file records the isolated legacy Control Plane's deployment and acceptance evidence. It does not supersede GROUP's canonical federation architecture.

## Current production acceptance — 2026-12-27

- Cloudflare Worker `symbiotyc-cloud-control-plane` version 11 is active at 100% traffic (deployment `d09b6429-331f-4d49-9edc-367f262e989c`).
- Production D1 migration `0004_worker_lease_lifecycle` is applied and recorded. The lifecycle columns and partial unique active-job index are present.
- Cloudflare Access protects the Worker hostname for the owner identity. Only the explicit `/v1/registry/*` paths are Access-bypassed; admin mutations verify short-lived GitHub Actions OIDC, while heartbeat verifies a per-worker credential. Dashboard and health paths remain behind Access.
- Anonymous probes confirmed registry routes reject missing application credentials and `/health` returns Access `login_required`.
- The read-only GitHub Actions OIDC registry probe passed on commit `3fb3ce41f971035418047641e84a8c3911c89483` (workflow run [52008203639](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/52008203639)).
- Production D1 currently contains zero workers, credentials, capabilities, leases, and worker events. No synthetic worker or credential has been created.
- A safe enrollment gate is documented in [production-worker-enrollment.md](production-worker-enrollment.md). Enrollment is intentionally blocked until a real persistent host and authenticated delivery channel are verified.

## Execution classes
| Class | Runtime | Trust boundary | Current evidence |
|---|---|---|---|
| Repository CI | Ephemeral GitHub-hosted Ubuntu 24.04 | Untrusted PR code; read-only repository permission | Bootstrap workflow committed; individual runs must be inspected |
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
- OIDC permissions are granted only for the specific workflow that needs short-lived federation.

## Acceptance gates
1. CI run succeeds and receipt artifact is downloadable.
2. Registry integration tests cover duplicate registration, expired leases and capability mismatch.
3. Dispatcher tests cover idempotent retries, cancellation and worker loss.
4. OIDC positive and negative tests prove repository/ref restrictions.
5. A real persistent worker is enrolled and health-checked through the approved control plane.
6. A live worker completes heartbeat and lease create/renew/release/expiry/revoke checks with ACL and audit verification.

A successful GitHub-hosted CI run proves repository CI only. It does not prove production compute capacity. Full F2 remains open until gates 5–6 pass.

## Worker Registry schema — implementation evidence
The additive D1 migrations create worker identity, capability, credential, lease, event, and migration-ledger tables. Production migration versions `0001_worker_registry` through `0004_worker_lease_lifecycle` are recorded in D1. The credential table stores SHA-256 hashes only; the raw `swk_` value is returned once by successful OIDC registration.

## Authentication and lifecycle implementation
The deployed Control Plane includes GitHub Actions OIDC-protected worker registration, inventory, drain, revoke, and lease create/renew/release/read routes. Worker heartbeat is authenticated by a per-worker credential. Lease operations use generation fencing, bounded TTL, capacity checks, and append-only audit events. Worker revocation revokes active credentials and active leases through guarded D1 batches.

Source-level tests and SQLite transaction tests validate SQL and API behavior, while the OIDC probe validates the deployed read path. These are not substitutes for a real worker's live lifecycle test.

## Remaining F2 gap
No production worker is registered and no production credential has been issued. Do not mark F2 complete until a real host is securely enrolled and the live runtime acceptance sequence in [production-worker-enrollment.md](production-worker-enrollment.md) passes.
