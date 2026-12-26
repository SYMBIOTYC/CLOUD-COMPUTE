# Worker Lease Lifecycle — implemented contract

**Status:** the original proposal in this file has been implemented in the Control Plane source and deployed to production. This page is retained as the historical contract and must not be read as saying the routes or migration are still design-only.

Implementation:
- API handlers: `services/control-plane/worker-registry-api.mjs`
- Production migration: `migrations/0004_worker_lease_lifecycle.sql`
- SQL/API regression tests: `tests/test_worker_lease_lifecycle_sql.py` and `tests/worker_registry_api.test.mjs`
- Production evidence and remaining acceptance gates: [architecture-and-acceptance.md](architecture-and-acceptance.md)
- Secure real-host enrollment and one-time credential handling: [production-worker-enrollment.md](production-worker-enrollment.md)

## Implemented behavior

The deployed Control Plane provides OIDC-admin-protected lease create, renew, release, and read operations. Lease creation requires a ready, non-revoked worker, enforces worker concurrency and one active lease per job, and uses a monotonically increasing generation as a fencing token. Renew and release require the current generation and a live active lease. Expiry and worker revocation use transition identifiers to correlate state changes with append-only audit events.

Worker registration and inventory, drain, and revoke are OIDC-admin protected. Heartbeat requires a per-worker bearer credential; D1 stores only its SHA-256 hash. Credentials expire after 30 days. Worker revocation disables active credentials and transitions the worker's active leases.

## Production state

As of 2026-12-27:
- Worker version 11 is active at 100% traffic behind Cloudflare Access.
- D1 migrations `0001_worker_registry` through `0004_worker_lease_lifecycle` are applied.
- The deployed GitHub Actions OIDC read-only registry probe succeeds.
- Production registry counts are zero for workers, credentials, capabilities, leases, and worker events. No synthetic worker or credential has been created.
- Full F2 acceptance remains open until a real persistent host is securely enrolled and live heartbeat, lease lifecycle, ACL, and audit checks pass.

## Important distinction

Source-level and SQLite transaction tests validate implementation logic; the deployed OIDC probe validates the authenticated read path. Neither proves a real worker can securely enroll, heartbeat, and complete a live lease cycle. Follow [production-worker-enrollment.md](production-worker-enrollment.md) before issuing any production worker credential.
