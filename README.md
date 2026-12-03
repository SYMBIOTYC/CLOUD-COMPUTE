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
- [Public Component Catalog — Compute class contracts sector](https://github.com/SYMBIOTYC/CLOUD/blob/main/docs/component-catalog.md) — verified catalog entry for this repository
- Sector: Compute Infrastructure / Scheduler
- [Sector Wiki] (private Cloud Wiki; access-controlled)
- [Component Wiki] (private Cloud Wiki; access-controlled)

### Ownership
- Platform architecture: private Cloud Wiki
- Public API contracts and catalogs: SYMBIOTYC/CLOUD
- Component implementation: this repository
- Cross-project inventory and relationships: SYMBIOTYC/Ecosystem-Registry

## Worker Registry implementation

The additive D1 schema is implemented in [migration 0001](migrations/0001_worker_registry.sql) and covered by [eight schema tests](tests/test_worker_registry_schema.py). It is deployed to the existing Cloudflare D1 control-state database. The deployed schema is not yet a Worker Registry API; registration, heartbeat, lease lifecycle and worker authentication endpoints remain the next implementation gate.

See [architecture and acceptance evidence](docs/architecture-and-acceptance.md).

## Worker credentials

[Migration 0002](migrations/0002_worker_credentials.sql) adds per-worker credential storage with SHA-256 hashes only, scoped JSON and one active credential per worker. Issuance and authentication endpoints are not implemented yet; no raw worker tokens have been created.

