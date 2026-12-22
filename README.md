# CLOUD-COMPUTE

Control-plane contracts and scheduling for Symbiotyc Compute Federation.

## Execution classes
- **Linux CI:** ephemeral GitHub-hosted Ubuntu 24.04 runners for repository checks.
- **CPU workers:** separately managed compute workers with explicit capabilities, capacity, leases, isolation, and provenance.
- **VPS:** persistent Ubuntu/Debian hosts for approved edge services. Public pull-request jobs must never run on these hosts.

## Security and delivery
Use least-privilege GitHub Actions permissions. Cloud access must use short-lived OIDC federation with repository and protected-ref restrictions; do not store service-account keys. Validate job payloads, enforce limits and idempotency, and record immutable execution receipts and artifact checksums.

This repository describes architecture and bootstrap contracts. A README or workflow does not prove that a registry, dispatcher, cloud trust, or persistent worker is deployed. Require successful run/deployment evidence before marking a phase complete.

## Documentation

[Architecture and acceptance](docs/architecture-and-acceptance.md)


## Bootstrap CI status

The Ubuntu 24.04 workflow validates the repository baseline and emits a short-lived CI execution receipt. A passing hosted CI run proves only that repository validation executed; it does not prove that a Worker Registry, dispatcher, cloud trust, or persistent compute worker is deployed.

## SYMBIOTYC Cloud — Documentation & Integration

### Canonical Documentation
- [Public API Wiki](https://github.com/SYMBIOTYC/CLOUD)
- [Public Site](https://symbiotyc.github.io/CLOUD/) — target URL; live publication not verified

### Component Documentation
- Sector: Compute Infrastructure / Scheduler
- [Sector Wiki] (private Cloud Wiki; access-controlled)
- [Component Wiki] (private Cloud Wiki; access-controlled)

### Ownership
- Platform architecture: private Cloud Wiki
- Public API contracts and catalogs: SYMBIOTYC/CLOUD
- Component implementation: this repository
- Cross-project inventory and relationships: SYMBIOTYC/Ecosystem-Registry

## Worker Registry implementation

The additive D1 schema is implemented in [migrations](migrations/) and deployed to the existing Cloudflare D1 control-state database. The source-controlled Control Plane includes GitHub Actions OIDC-protected registration, inventory, drain and revoke routes, plus worker-token-authenticated heartbeat. Production Worker deployment and public endpoint activation remain separate acceptance gates.

See [architecture and acceptance evidence](docs/architecture-and-acceptance.md).

## Worker credentials

[Migration 0002](migrations/0002_worker_credentials.sql) adds per-worker credential storage with SHA-256 hashes only, scoped JSON and one active credential per worker. OIDC-protected registration issues a 256-bit `swk_` credential once; only its SHA-256 hash is persisted, and the credential expires after 30 days. Worker-token-authenticated heartbeat updates the registry. OIDC-protected `drain` preserves heartbeat access, while `revoke` disables the worker and revokes all active credentials. No production worker credential has been issued, and the active Cloudflare Worker has not yet been updated to this source.



## Worker Lease Lifecycle

The source-controlled Control Plane includes OIDC-admin-protected lease create, renew, release and read routes, generation fencing, concurrency checks, and atomic lease expiry/revocation audit transitions. Migration 0004 and SQLite SQL-level regression tests are source-controlled. **Migration 0004 has not been applied to production D1, and the deployed Worker has not been updated.** See [lease lifecycle acceptance evidence](docs/architecture-and-acceptance.md#worker-lease-lifecycle--source-implementation-status-2026-12-22).
