# Worker Lease Lifecycle — implemented contract

**Status:** the original proposal in this file has been implemented in the Control Plane source and deployed to production. This page is retained as the historical contract and must not be read as saying the routes or migration are still design-only.

Implementation:
- API handlers: `services/control-plane/worker-registry-api.mjs`
- Production migrations: `migrations/0004_worker_lease_lifecycle.sql` and `migrations/0005_worker_host_heartbeat_lease.sql`
- SQL/API regression tests: `tests/test_worker_lease_lifecycle_sql.py` and `tests/worker_registry_api.test.mjs`
- Production evidence and remaining acceptance gates: [architecture-and-acceptance.md](architecture-and-acceptance.md)
- Secure real-host enrollment and one-time credential handling: [production-worker-enrollment.md](production-worker-enrollment.md)

## Implemented behavior

The deployed Control Plane provides OIDC-admin-protected lease create, renew, release, and read operations. Lease creation requires a ready, non-revoked worker, enforces worker concurrency and one active lease per job, and uses a monotonically increasing generation as a fencing token. Renew and release require the current generation and a live active lease. Expiry and worker revocation use transition identifiers to correlate state changes with append-only audit events.

Worker registration and inventory, drain, and revoke are OIDC-admin protected. Heartbeat requires a per-worker bearer credential; D1 stores only its SHA-256 hash. Credentials expire after 30 days. Worker revocation disables active credentials and transitions the worker's active leases.

## Production state

As of 2027-01-01:
- Worker version 13 is active at 100% traffic behind Cloudflare Access.
- D1 migrations `0001_worker_registry` through `0005_worker_host_heartbeat_lease` are applied.
- Production E2E [#53126100175](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53126100175) verified worker registration, a 120-second host-presence lease, monotonic heartbeat fencing, staged credential rotation and old-key revocation.
- The E2E worker and credentials were revoked; no active real Ubuntu host or job lease is enrolled.
- Full F2 acceptance remains open until a real persistent host is securely enrolled and live desktop/integration continuity is validated.

## Important distinction

Source-level and SQLite transaction tests validate implementation logic; the deployed OIDC probe validates the authenticated read path. Neither proves a real worker can securely enroll, heartbeat, and complete a live lease cycle. Follow [production-worker-enrollment.md](production-worker-enrollment.md) before issuing any production worker credential.


## Separate host-presence lease (implemented by PR #40)

The per-job lease above is not the same as a persistent Ubuntu host-presence lease.

The Worker Registry extension merged in [PR #40](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/40), deployed to Worker version 12 and backed by D1 migration 0005, adds a 120-second host-presence expiry, renewed by [UBUNTU-TIME](https://github.com/SYMBIOTYC/UBUNTU-TIME) every 30 seconds. It stores boot ID, monotonic heartbeat sequence, agent version and bounded health metadata. New per-job lease creation is rejected when the host-presence lease is missing or expired.

This presence lease is an admission/fencing signal only. It never instructs the Ubuntu host to stop, reboot, replace its desktop, restart user services, or tear down Cloudflare Tunnel. Existing processes and user connections continue through control-plane outage.

Migration 0005 is deployed. The remaining gate is a genuine persistent Ubuntu host, its one-time credential handoff and live service/noVNC acceptance.


## Host presence read model

[PR #43](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/43) extends the OIDC-admin `GET /v1/registry/workers` response. It returns host boot ID, heartbeat sequence, agent version, parsed health, `ACTIVE` / `EXPIRED` / `NOT_SEEN` presence and remaining host-lease seconds. Raw `health_json`, credentials and token hashes are not returned. This read model is deployed in Worker v13; heartbeat and lease authority are unchanged.
