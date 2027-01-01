# Ubuntu Time production integration status

Date: 2027-01-01

## Deployed control plane

- Worker Registry change [PR #40](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/40) merged as `149c8d5a157eb5587fac1598474584a5ed565700`.
- Production D1 migration `0005_worker_host_heartbeat_lease` applied.
- Cloudflare Worker `symbiotyc-cloud-control-plane` v13 deployed at 100%.
- Production E2E [#53126100175](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53126100175) passed temporary worker registration, 120-second host-presence lease, sequence fencing, staged credential rotation, old-key rejection and replay rejection.
- Temporary E2E workers and credentials were revoked after the test (2 revoked workers, 3 inactive credentials, 0 leases).
- [PR #43](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/43) added the admin inventory read model; Worker v13 exposes `ACTIVE` / `EXPIRED` / `NOT_SEEN`, remaining host-lease seconds, boot ID, sequence, agent version and health without credentials.

## Host continuity contract

[UBUNTU-TIME](https://github.com/SYMBIOTYC/UBUNTU-TIME) owns persistent host heartbeat and lifecycle policy. Its agent sends a 30-second heartbeat; Registry host-presence TTL is 120 seconds. Host-presence expiry only blocks new compute assignments. It never shuts down the host or stops user processes.

[UBUNTU-RUNNER](https://github.com/SYMBIOTYC/UBUNTU-RUNNER) remains a disposable GitHub Actions executor. Runner A→B→C rotation must not restart the persistent host, desktop, browser, DB, containers, Tunnel, user applications or integrations.

## Cloudflare desktop staging

- Access app: `SYMBIOTYC Ubuntu Remote Desktop`, `desktop.symbiotyc.net`, owner-only policy.
- Tunnel: `ubuntu-time-desktop`, ID `cd8976fa-3b65-4adc-aafd-19a75adee20a`.
- Tunnel route configured to `http://127.0.0.1:6080` with origin-side Access JWT validation and a final 404 fallback.
- Tunnel has no connector and is inactive. No `desktop.symbiotyc.net` DNS record exists.

## Remaining blocker

No real persistent Ubuntu VM/host is currently provisioned, enrolled or online. Therefore:
- Host agent is not installed on a production machine.
- Tunnel credential has not been installed on a host.
- DNS and public ingress are not active.
- No real noVNC screenshot or browser reconnect E2E can be produced.
- User's live services/integrations cannot yet be tested across Runner rotation.

The infrastructure and deployment contracts are ready. The remaining work requires an authorized persistent Ubuntu host and secure management access to it.
