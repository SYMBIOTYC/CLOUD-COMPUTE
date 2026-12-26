# CLOUD-COMPUTE

Control-plane contracts and scheduling for Symbiotyc Compute Federation.

> **Architecture boundary:** this repository contains a separately deployed legacy/isolated Worker Registry and lease lifecycle implementation. It is not the canonical federation Worker Registry. **SYMBIOTYC/GROUP owns authoritative Worker identity, enrollment, heartbeat, scheduling, capacity reservations, dispatch coordination, and audit.** Do not enroll production workers into this repository's legacy registry or enable a second scheduler. Use [GROUP](https://github.com/SYMBIOTYC/GROUP) and its approved enrollment contract for canonical federation work.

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

The Ubuntu 24.04 workflow validates the repository baseline and emits a short-lived CI execution receipt. A passing hosted CI run proves only that repository validation executed; it does not prove a Worker Registry, dispatcher, cloud trust, or persistent compute worker is deployed.

## SYMBIOTYC Cloud — Documentation & Integration

### Canonical Documentation
- [Public API Wiki](https://github.com/SYMBIOTYC/CLOUD)
- [Public Site](https://symbiotyc.github.io/CLOUD/) — target URL; live publication not verified

### Component Documentation
- Sector: Compute Infrastructure / Scheduler
- [Sector Wiki] (private Cloud Wiki; access-controlled)
- [Component Wiki] (private Cloud Wiki; access-controlled)

### Ownership
- Platform architecture and federation Worker Registry: [SYMBIOTYC/GROUP](https://github.com/SYMBIOTYC/GROUP)
- Public API contracts and catalogs: SYMBIOTYC/CLOUD
- This repository: isolated legacy Control Plane, its OIDC integration, and lease lifecycle implementation
- Cross-project inventory and relationships: SYMBIOTYC/Ecosystem-Registry

## Isolated legacy Worker Registry

This repository's additive D1 schema and lease lifecycle migration are deployed to the separate Cloudflare D1 database `symbiotyc-control-state`. Cloudflare Access protects the Worker hostname; registry routes additionally require GitHub Actions OIDC or a per-worker credential. Worker version 11 is active.

The legacy registry currently has no workers, credentials, capabilities, leases, or worker events. Its OIDC read-only probe is not evidence of canonical GROUP enrollment, a live federation worker, or production compute capacity. Do not issue a worker credential here unless a separate, explicitly approved use case requires this isolated registry.

See [architecture and acceptance evidence](docs/architecture-and-acceptance.md) and the [GROUP Worker Registry contract](https://github.com/SYMBIOTYC/GROUP/blob/main/docs/worker-identity-and-enrollment-contract.md).
