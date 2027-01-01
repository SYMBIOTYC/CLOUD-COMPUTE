# Production worker enrollment gate

**Status: control-plane implementation deployed; real-host enrollment remains blocked on an authenticated target host.** Production Worker Registry heartbeat metadata, the 120-second host-presence lease and credential rotation are deployed and verified with a temporary E2E worker. The test worker and its credentials were revoked after the run. No real persistent Ubuntu host is enrolled.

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

## Current production snapshot (2027-01-01)

- Cloudflare Worker version 13 is active at 100%.
- D1 migrations `0001` through `0005_worker_host_heartbeat_lease` are applied.
- Isolated production E2E [#53126100175](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/actions/runs/53126100175) registered temporary workers, verified 120-second host presence, sequence fencing and staged credential rotation, then revoked all probe workers and credentials.
- Worker v13 adds the OIDC-admin inventory read model with ACTIVE/EXPIRED/NOT_SEEN, remaining TTL, boot ID, sequence, agent version and health; credentials and hashes are redacted.
- The inventory therefore contains revoked E2E audit rows but no active real host credential or job lease.
- A genuine persistent Ubuntu host still needs secure enrollment, first heartbeat and live service/noVNC tests.

Do not register a synthetic worker except through the isolated CI probe that automatically revokes it.


## Persistent Ubuntu host enrollment (UBUNTU-TIME)

The persistent Ubuntu host path is implemented by [SYMBIOTYC/UBUNTU-TIME](https://github.com/SYMBIOTYC/UBUNTU-TIME), not by a GitHub-hosted Runner. The host agent is installed as a host-owned systemd service and uses this Registry's workerId and swk_ credential.

The deployed host extension from [PR #40](https://github.com/SYMBIOTYC/CLOUD-COMPUTE/pull/40) provides:
- exact heartbeat schema with hostId, bootId, monotonic sequence, agentVersion and bounded health;
- a 120-second host-presence lease independent of per-job leases;
- admission fencing so expired hosts do not receive new job leases;
- self-service key rotation: active credential remains usable until the replacement's first valid heartbeat.

The matching agent sends heartbeats every 30 seconds and stages key renewal at day 20 of the 30-day token lifetime. Host lease expiry only affects new task admission. It must not trigger a host shutdown, service restart, desktop replacement or Tunnel teardown.

**Current gate:** the Registry API/schema and Worker are deployed; production E2E passed. There is still no real persistent Ubuntu host enrolled. Do not treat a GitHub Actions runner as that host.
