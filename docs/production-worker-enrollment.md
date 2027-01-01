# Production worker enrollment gate

**Status: blocked on an authenticated target host.** The Control Plane can register a worker and return a one-time credential, but production currently has no worker, credential, capability row, lease, or lifecycle event. Do not register a synthetic worker to make acceptance appear green.

## Preconditions

Before calling `POST /v1/registry/workers/register`, the operator must have:

1. A real, persistent host selected for compute work, with its owner and purpose confirmed.
2. A verified management channel to that host (prefer the existing Symbiotyc RemoteView identity/ACL/audit path; otherwise use an already-authorized SSH channel).
3. A host-side bootstrap that stores the credential outside the repository and logs, with restrictive file permissions and a documented rotation/revocation path.
4. A declared runtime, OS/architecture, software version, concurrency limit, and narrowly scoped capability list.
5. An operator-approved worker ID that uniquely identifies that host.

If any precondition is missing, stop before registration. In particular, do not issue a credential merely to test the registration endpoint.

## One-time credential handling

The registration endpoint is OIDC-admin protected and returns a `swk_` bearer credential once. D1 stores only its SHA-256 hash. Treat the response as a secret:

- Never print the response or credential to workflow logs.
- Never upload it as an Actions artifact, cache it, commit it, or put it in a URL or command-line argument.
- Transfer it only through the already-authenticated host-management channel, preferably as stdin; write it on the host to a root-owned file with mode `0600`.
- Verify the file owner/mode and perform the first heartbeat from the target host.
- If delivery or verification fails, revoke the worker immediately through the OIDC-protected revoke route; do not retry by creating another worker ID.

A GitHub-hosted runner is appropriate for the short-lived OIDC control-plane call. It is not itself the persistent production worker and must not be registered as one.

## Acceptance sequence

After enrollment, record evidence without recording the bearer credential:

1. OIDC registration returns `201`; registry inventory shows the expected worker in `registered` state.
2. The target host sends an authenticated heartbeat; the worker becomes `ready`.
3. Confirm the heartbeat event and credential `last_used_at` in D1; verify no token material is stored.
4. Create a lease for a non-sensitive test job; verify capacity and unique-active-job guards.
5. Renew with the current generation; verify generation is unchanged and the expiry moves forward.
6. Release with the current generation; verify the terminal state and exactly one release event.
7. Exercise expiry on a separate short-lived test lease and verify `expired` plus its audit event.
8. Exercise worker revoke only after the worker has no production workload; verify credential revocation, lease revocation/expiry, and append-only audit events.
9. Verify wrong/missing credentials and wrong OIDC trust claims are rejected.

Do not revoke a worker that is carrying real work just to complete a test. Use a dedicated, explicitly approved test worker for destructive lifecycle checks.

## Current production snapshot

As of 2026-12-27, the production D1 registry has zero workers, credentials, capabilities, leases, and events. This is an intentional clean state, not evidence of a completed runtime acceptance. Worker version 11 is active at 100%; migration `0004_worker_lease_lifecycle` is applied; the GitHub Actions OIDC read-only probe succeeds. Full F2 acceptance remains open until a real host completes the sequence above.


## Persistent Ubuntu host enrollment (UBUNTU-TIME)

The persistent Ubuntu host path is implemented by [SYMBIOTYC/UBUNTU-TIME](https://github.com/SYMBIOTYC/UBUNTU-TIME), not by a GitHub-hosted Runner. The host agent is installed as a host-owned systemd service and uses this Registry's workerId and swk_ credential.

The proposed host extension in [PR #40](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/40) adds:
- exact heartbeat schema with hostId, bootId, monotonic sequence, agentVersion and bounded health;
- a 120-second host-presence lease independent of per-job leases;
- admission fencing so expired hosts do not receive new job leases;
- self-service key rotation: active credential remains usable until the replacement's first valid heartbeat.

The matching agent sends heartbeats every 30 seconds and stages key renewal at day 20 of the 30-day token lifetime. Host lease expiry only affects new task admission. It must not trigger a host shutdown, service restart, desktop replacement or Tunnel teardown.

**Current gate:** PR #40 is still draft/unmerged, D1 migration 0005 is not in production, and there is no real host enrolled. Keep the registry empty until a persistent Ubuntu host and secure one-time credential handoff are available. Do not treat a GitHub Actions runner as that host.
