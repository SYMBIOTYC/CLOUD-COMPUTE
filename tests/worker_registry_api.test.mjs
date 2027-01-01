import test from "node:test";
import assert from "node:assert/strict";
import { validateWorkerRegistration } from "../services/control-plane/worker-registry-api.mjs";

const valid = {
  workerId: "linux-runner-01",
  displayName: "Linux Runner 01",
  runtime: "node-22",
  osArch: "linux-x64",
  softwareVersion: "0.1.0",
  maxConcurrency: 2,
  capabilities: ["node", "python"],
  labels: { pool: "github-hosted" },
};

test("worker credentials require an explicit heartbeat scope", async () => {
  const { hasWorkerScope } = await import("../services/control-plane/worker-registry-api.mjs");
  assert.equal(hasWorkerScope('{"heartbeat":true}', "heartbeat"), true);
  assert.equal(hasWorkerScope('{"inventory":true}', "heartbeat"), false);
  assert.equal(hasWorkerScope('{"heartbeat":false}', "heartbeat"), false);
  assert.equal(hasWorkerScope('[]', "heartbeat"), false);
  assert.equal(hasWorkerScope("not-json", "heartbeat"), false);
});

test("accepts a complete worker registration contract", () => {
  assert.equal(validateWorkerRegistration(valid), null);
});

test("rejects non-object payloads", () => {
  assert.equal(validateWorkerRegistration(null), "invalid_body");
  assert.equal(validateWorkerRegistration([]), "invalid_body");
});

test("rejects blank or oversized identity fields", () => {
  assert.equal(validateWorkerRegistration({ ...valid, workerId: " " }), "invalid_workerId");
  assert.equal(validateWorkerRegistration({ ...valid, displayName: "x".repeat(161) }), "invalid_displayName");
});

test("rejects invalid concurrency limits", () => {
  assert.equal(validateWorkerRegistration({ ...valid, maxConcurrency: 0 }), "invalid_maxConcurrency");
  assert.equal(validateWorkerRegistration({ ...valid, maxConcurrency: 257 }), "invalid_maxConcurrency");
  assert.equal(validateWorkerRegistration({ ...valid, maxConcurrency: 1.5 }), "invalid_maxConcurrency");
});

test("rejects malformed capability and label collections", () => {
  assert.equal(validateWorkerRegistration({ ...valid, capabilities: "node" }), "invalid_capabilities");
  assert.equal(validateWorkerRegistration({ ...valid, capabilities: [""] }), "invalid_capabilities");
  assert.equal(validateWorkerRegistration({ ...valid, labels: [] }), "invalid_labels");
});

test("aligns worker identity and runtime lengths with D1 constraints", () => {
  assert.equal(validateWorkerRegistration({ ...valid, workerId: "ab" }), "invalid_workerId");
  assert.equal(validateWorkerRegistration({ ...valid, runtime: "r".repeat(81) }), "invalid_runtime");
  assert.equal(validateWorkerRegistration({ ...valid, osArch: "a".repeat(81) }), "invalid_osArch");
  assert.equal(validateWorkerRegistration({ ...valid, softwareVersion: "v".repeat(81) }), "invalid_softwareVersion");
});

test("rejects duplicate capabilities before the D1 batch", () => {
  assert.equal(validateWorkerRegistration({ ...valid, capabilities: ["node", " node "] }), "invalid_capabilities");
});

test("restricts worker IDs to a safe bounded identifier alphabet", () => {
  assert.equal(validateWorkerRegistration({ ...valid, workerId: "../runner" }), "invalid_workerId");
  assert.equal(validateWorkerRegistration({ ...valid, workerId: "runner-01" }), null);
});

test("bounds labels to small scalar metadata", () => {
  assert.equal(validateWorkerRegistration({ ...valid, labels: { region: "eu", ephemeral: true } }), null);
  assert.equal(validateWorkerRegistration({ ...valid, labels: { nested: { region: "eu" } } }), "invalid_labels");
  assert.equal(validateWorkerRegistration({ ...valid, labels: Object.fromEntries(
    Array.from({ length: 33 }, (_, index) => ["key" + index, "value"])
  ) }), "invalid_labels");
  assert.equal(validateWorkerRegistration({ ...valid, labels: { region: "x".repeat(129) } }), "invalid_labels");
});


test("measures registration payload limits in UTF-8 bytes, not UTF-16 code units", async () => {
  const { isRegistrationPayloadTooLarge } = await import("../services/control-plane/worker-registry-api.mjs");
  assert.equal(isRegistrationPayloadTooLarge("a".repeat(16384)), false);
  assert.equal(isRegistrationPayloadTooLarge("я".repeat(8193)), true);
  assert.equal(isRegistrationPayloadTooLarge("я".repeat(8192)), false);
});


test("reads registration bodies with a streaming UTF-8 byte limit when Content-Length is absent", async () => {
  const { readBoundedRegistrationBody } = await import("../services/control-plane/worker-registry-api.mjs");
  const request = new Request("https://example.test/v1/registry/workers/register", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("я".repeat(8193)));
        controller.close();
      },
    }),
    duplex: "half",
  });
  const result = await readBoundedRegistrationBody(request);
  assert.equal(result.tooLarge, true);
  assert.equal(result.body, null);
});

test("accepts a registration body exactly at the streaming UTF-8 byte limit", async () => {
  const { readBoundedRegistrationBody } = await import("../services/control-plane/worker-registry-api.mjs");
  const expected = "я".repeat(8192);
  const request = new Request("https://example.test/v1/registry/workers/register", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(expected));
        controller.close();
      },
    }),
    duplex: "half",
  });
  const result = await readBoundedRegistrationBody(request);
  assert.equal(result.tooLarge, false);
  assert.equal(result.body, expected);
});


import { webcrypto } from "node:crypto";
import { handleWorkerRegistryRequest } from "../services/control-plane/worker-registry-api.mjs";

const adminConfig = {
  GITHUB_OIDC_AUDIENCE: "symbiotyc-cloud-control-plane",
  GITHUB_OIDC_REPOSITORY: "SYMBIOTYC/CLOUD-COMPUTE",
  GITHUB_OIDC_REF: "refs/heads/main",
  GITHUB_OIDC_WORKFLOW_REF: "SYMBIOTYC/CLOUD-COMPUTE/.github/workflows/linux-ci.yml@refs/heads/main",
};

let cachedAdminAuth;
async function makeAdminAuth() {
  if (cachedAdminAuth) return cachedAdminAuth;
  const keys = await webcrypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await webcrypto.subtle.exportKey("jwk", keys.publicKey);
  jwk.kid = "lifecycle-test-key";
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwk.kid })).toString("base64url");
  const claims = {
    iss: "https://token.actions.githubusercontent.com",
    aud: adminConfig.GITHUB_OIDC_AUDIENCE,
    sub: "repo:SYMBIOTYC/CLOUD-COMPUTE:ref:refs/heads/main",
    repository: adminConfig.GITHUB_OIDC_REPOSITORY,
    ref: adminConfig.GITHUB_OIDC_REF,
    workflow_ref: adminConfig.GITHUB_OIDC_WORKFLOW_REF,
    event_name: "push",
    iat: now - 5,
    nbf: now - 5,
    exp: now + 120,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = header + "." + payload;
  const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(signingInput));
  cachedAdminAuth = {
    authorization: "Bearer " + signingInput + "." + Buffer.from(signature).toString("base64url"),
    jwks: { keys: [jwk] },
  };
  return cachedAdminAuth;
}

function lifecycleDb(worker, batchChanges = []) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      const statement = {
        sql,
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("FROM compute_workers") && sql.includes("WHERE worker_id=?")) return worker;
          return null;
        },
      };
      return statement;
    },
    async batch(statements) {
      calls.push(...statements.map(statement => ({ sql: statement.sql, args: statement.args })));
      return statements.map((statement, index) => ({
        success: true, meta: { changes: batchChanges[index] ?? 1 },
      }));
    },
  };
}

async function withAdminRequest(path, worker, batchChanges = []) {
  const auth = await makeAdminAuth();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(auth.jwks);
  try {
    const db = lifecycleDb(worker, batchChanges);
    const response = await handleWorkerRegistryRequest(
      new Request("https://control.example" + path, { method: "POST", headers: { authorization: auth.authorization } }),
      { ...adminConfig, STATE_DB: db },
    );
    return { response, db };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("drains a registered worker and appends an audit event without revoking its credential", async () => {
  const { response, db } = await withAdminRequest("/v1/registry/workers/runner-01/drain", {
    worker_id: "runner-01", state: "ready", revoked_at: null,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, workerId: "runner-01", state: "draining" });
  assert.equal(db.calls.length, 2);
  assert.match(db.calls[0].sql, /UPDATE compute_workers SET state='draining'/);
  assert.match(db.calls[1].sql, /INSERT INTO compute_worker_events/);
  assert.ok(db.calls[1].sql.includes("WHERE changes()>0"));
  assert.equal(db.calls.some(call => /UPDATE compute_worker_credentials/.test(call.sql)), false);
});

test("revokes a worker, all active credentials, and appends an audit event", async () => {
  const { response, db } = await withAdminRequest("/v1/registry/workers/runner-01/revoke", {
    worker_id: "runner-01", state: "draining", revoked_at: null,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, workerId: "runner-01", state: "revoked" });
  assert.equal(db.calls.length, 7);
  assert.match(db.calls[0].sql, /UPDATE compute_workers SET state='revoked'/);
  assert.match(db.calls[1].sql, /INSERT INTO compute_worker_events/);
  assert.ok(db.calls[1].sql.includes("WHERE changes()>0"));
  assert.match(db.calls[2].sql, /UPDATE compute_worker_credentials SET revoked_at/);
  assert.match(db.calls[3].sql, /UPDATE compute_worker_leases SET status='expired'/);
  assert.match(db.calls[4].sql, /expired_transition_id/);
  assert.match(db.calls[5].sql, /UPDATE compute_worker_leases SET status='revoked'/);
  assert.match(db.calls[6].sql, /revoked_transition_id/);
  assert.notEqual(db.calls[3].args[1], db.calls[5].args[1]);
});

test("rejects lifecycle mutations when the worker does not exist", async () => {
  const { response, db } = await withAdminRequest("/v1/registry/workers/missing/drain", null);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: "worker_not_found" });
  assert.equal(db.calls.length, 0);
});

test("requires GitHub OIDC authorization for lifecycle mutations", async () => {
  const response = await handleWorkerRegistryRequest(
    new Request("https://control.example/v1/registry/workers/runner-01/drain", { method: "POST" }),
    { ...adminConfig, STATE_DB: lifecycleDb({ worker_id: "runner-01", state: "ready", revoked_at: null }) },
  );
  assert.equal(response.status, 401);
});


import { hashWorkerToken } from "../services/worker-registry/auth.mjs";

const validHostHeartbeat = {
  hostId: "runner-01",
  bootId: "7e9c2f20-ecdd-4ec4-84f4-19981ea31111",
  sequence: 1,
  agentVersion: "0.1.0",
  health: {
    state: "healthy",
    load1m: 0.25,
    memoryTotalBytes: 1024,
    memoryAvailableBytes: 512,
    uptimeSeconds: 123,
  },
};

async function withHeartbeatRequest(batchChanges, body = validHostHeartbeat, currentWorker = null) {
  const token = "swk_" + "A".repeat(43);
  const tokenHash = await hashWorkerToken(token);
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      return {
        sql, args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("FROM compute_worker_credentials")) {
            return {
              credential_id: "credential-01", token_hash: tokenHash,
              worker_id: "runner-01", scopes_json: '{"heartbeat":true}',
              state: "ready", revoked_at: null,
            };
          }
          if (sql.includes("FROM compute_workers")) {
            return currentWorker || (batchChanges[0] === 0
              ? { state: "revoked", revoked_at: "2027-01-01T12:00:00.000Z", heartbeat_sequence: 0 }
              : { state: "ready", revoked_at: null, heartbeat_sequence: 0 });
          }
          return null;
        },
      };
    },
    async batch(statements) {
      calls.push(...statements.map(statement => ({ sql: statement.sql, args: statement.args })));
      return statements.map((statement, index) => ({
        success: true, meta: { changes: batchChanges[index] ?? 0 },
      }));
    },
  };
  const response = await handleWorkerRegistryRequest(
    new Request("https://control.example/v1/registry/heartbeat", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { STATE_DB: db },
  );
  return { response, db };
}

test("does not report heartbeat success or append an event when revoke wins the race", async () => {
  const { response, db } = await withHeartbeatRequest([0, 0, 0]);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "unauthorized" });
  assert.equal(db.calls.length, 3);
  assert.ok(db.calls.every(call => !/INSERT INTO compute_worker_events/.test(call.sql)
    || /WHERE changes\(\)>0/.test(call.sql)));
  assert.match(db.calls[0].sql, /revoked_at IS NULL/);
  assert.match(db.calls[0].sql, /EXISTS/);
  assert.match(db.calls[1].sql, /EXISTS/);
});

test("records a heartbeat only after guarded worker and credential updates succeed", async () => {
  const { response, db } = await withHeartbeatRequest([1, 1, 1]);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).workerId, "runner-01");
  assert.equal(db.calls.length, 3);
  assert.match(db.calls[2].sql, /INSERT INTO compute_worker_events/);
  assert.match(db.calls[2].sql, /WHERE changes\(\)>0/);
});


import {
  validateLeaseCreateBody,
  validateLeaseRenewBody,
  validateLeaseReleaseBody,
} from "../services/control-plane/worker-registry-api.mjs";

test("accepts bounded lease create requests and rejects unknown fields", () => {
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: "job-123", ttlSeconds: 300,
  }), null);
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: "job-123", ttlSeconds: 300, generation: 1,
  }), "invalid_body");
});

test("validates lease create identity and TTL boundaries", () => {
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: "job-123", ttlSeconds: 30,
  }), null);
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: "job-123", ttlSeconds: 3600,
  }), null);
  assert.equal(validateLeaseCreateBody({
    workerId: "ab", jobId: "job-123", ttlSeconds: 300,
  }), "invalid_worker_id");
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: "job-123", ttlSeconds: 29,
  }), "invalid_ttl");
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: "job-123", ttlSeconds: 3601,
  }), "invalid_ttl");
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: " job-123", ttlSeconds: 300,
  }), "invalid_job_id");
  assert.equal(validateLeaseCreateBody({
    workerId: "runner-01", jobId: "job\n123", ttlSeconds: 300,
  }), "invalid_job_id");
});

test("validates renew and release generation contracts", () => {
  assert.equal(validateLeaseRenewBody({ generation: 1, ttlSeconds: 30 }), null);
  assert.equal(validateLeaseRenewBody({ generation: 0, ttlSeconds: 30 }), "invalid_generation");
  assert.equal(validateLeaseRenewBody({ generation: 1, ttlSeconds: 3601 }), "invalid_ttl");
  assert.equal(validateLeaseReleaseBody({ generation: 1 }), null);
  assert.equal(validateLeaseReleaseBody({ generation: 1, extra: true }), "invalid_body");
  assert.equal(validateLeaseReleaseBody({ generation: 1.5 }), "invalid_generation");
});

test("requires GitHub OIDC authorization for every lease route", async () => {
  for (const [path, method] of [
    ["/v1/registry/leases", "POST"],
    ["/v1/registry/leases/lease-01/renew", "POST"],
    ["/v1/registry/leases/lease-01/release", "POST"],
    ["/v1/registry/leases/lease-01", "GET"],
  ]) {
    const response = await handleWorkerRegistryRequest(
      new Request("https://control.example" + path, { method }),
      { ...adminConfig, STATE_DB: lifecycleDb(null) },
    );
    assert.equal(response.status, 401, path);
  }
});


function leaseLifecycleDb({ worker = null, lease = null, afterBatchLease = null, changes = [] } = {}) {
  const calls = [];
  let leaseReads = 0;
  return {
    calls,
    prepare(sql) {
      const statement = {
        sql, args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("FROM compute_workers") && sql.includes("WHERE worker_id=?")) return worker;
          if (sql.includes("FROM compute_worker_leases") && sql.includes("WHERE lease_id=?")) {
            const result = leaseReads === 0 ? lease : (afterBatchLease ?? lease);
            leaseReads += 1;
            return result;
          }
          return null;
        },
      };
      return statement;
    },
    async batch(statements) {
      calls.push(...statements.map(statement => ({ sql: statement.sql, args: statement.args })));
      return statements.map((statement, index) => ({
        success: true, meta: { changes: changes[index] ?? 1 },
      }));
    },
  };
}

async function withAdminDbRequest(request, db) {
  const auth = await makeAdminAuth();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(auth.jwks);
  try {
    const headers = new Headers(request.headers);
    headers.set("authorization", auth.authorization);
    const authorizedRequest = new Request(request, { headers });
    const response = await handleWorkerRegistryRequest(authorizedRequest, { ...adminConfig, STATE_DB: db });
    return response;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("creates a lease only through guarded worker capacity and job uniqueness checks", async () => {
  const lease = {
    lease_id: "lease-created-01", worker_id: "runner-01", job_id: "job-123",
    status: "active", generation: 1, issued_at: "2026-12-22T06:00:00.000Z",
    renewed_at: null, expires_at: "2099-01-01T00:00:00.000Z",
    released_at: null, expired_at: null, revoked_at: null,
  };
  const db = leaseLifecycleDb({
    worker: {
      worker_id: "runner-01", state: "ready", max_concurrency: 2, revoked_at: null,
      host_lease_expires_at: "2099-01-01T00:00:00.000Z",
    },
    lease,
    changes: [0, 0, 1, 1],
  });
  const response = await withAdminDbRequest(
    new Request("https://control.example/v1/registry/leases", {
      method: "POST",
      headers: { authorization: "Bearer placeholder", "content-type": "application/json" },
      body: JSON.stringify({ workerId: "runner-01", jobId: "job-123", ttlSeconds: 300 }),
    }),
    db,
  );
  assert.equal(response.status, 201);
  assert.equal((await response.json()).lease.leaseId, "lease-created-01");
  assert.equal(db.calls.length, 4);
  assert.match(db.calls[2].sql, /max_concurrency/);
  assert.match(db.calls[2].sql, /NOT EXISTS/);
  assert.match(db.calls[3].sql, /WHERE lease_id=\? AND changes\(\)>0/);
});

test("returns same-generation release as idempotent without another transition", async () => {
  const lease = {
    lease_id: "lease-released-01", worker_id: "runner-01", job_id: "job-123",
    status: "released", generation: 2, issued_at: "2026-12-22T06:00:00.000Z",
    renewed_at: null, expires_at: "2099-01-01T00:00:00.000Z",
    released_at: "2026-12-22T06:01:00.000Z", expired_at: null, revoked_at: null,
  };
  const db = leaseLifecycleDb({ lease });
  const response = await withAdminDbRequest(
    new Request("https://control.example/v1/registry/leases/lease-released-01/release", {
      method: "POST",
      headers: { authorization: "Bearer placeholder", "content-type": "application/json" },
      body: JSON.stringify({ generation: 2 }),
    }),
    db,
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).lease.status, "released");
  assert.equal(db.calls.length, 0);
});


test("reconciles active leases when an already-revoked worker is retried", async () => {
  const worker = {
    worker_id: "runner-01", state: "revoked",
    revoked_at: "2026-12-22T06:00:00.000Z",
  };
  const { response, db } = await withAdminRequest(
    "/v1/registry/workers/runner-01/revoke",
    worker,
    [0, 0, 0, 0, 0, 1, 1],
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, workerId: "runner-01", state: "revoked" });
  assert.match(db.calls[5].sql, /UPDATE compute_worker_leases SET status='revoked'/);
  assert.match(db.calls[6].sql, /revoked_transition_id/);
});


test("renews only the matching active generation and appends one audit event", async () => {
  const lease = {
    lease_id: "lease-renew-01", worker_id: "runner-01", job_id: "job-123",
    status: "active", generation: 3, issued_at: "2026-12-22T06:00:00.000Z",
    renewed_at: null, expires_at: "2099-01-01T00:00:00.000Z",
    released_at: null, expired_at: null, revoked_at: null,
  };
  const renewed = { ...lease, renewed_at: "2026-12-22T06:10:00.000Z" };
  const db = leaseLifecycleDb({ lease, afterBatchLease: renewed, changes: [1, 1] });
  const response = await withAdminDbRequest(
    new Request("https://control.example/v1/registry/leases/lease-renew-01/renew", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ generation: 3, ttlSeconds: 600 }),
    }),
    db,
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).lease.generation, 3);
  assert.match(db.calls[0].sql, /generation=\? AND status='active'/);
  assert.match(db.calls[0].sql, /EXISTS\(SELECT 1 FROM compute_workers/);
  assert.equal(db.calls[1].args[2], "lease_renewed");
});

test("rejects a stale lease generation before attempting renewal", async () => {
  const lease = {
    lease_id: "lease-renew-02", worker_id: "runner-01", job_id: "job-123",
    status: "active", generation: 4, issued_at: "2026-12-22T06:00:00.000Z",
    renewed_at: null, expires_at: "2099-01-01T00:00:00.000Z",
    released_at: null, expired_at: null, revoked_at: null,
  };
  const db = leaseLifecycleDb({ lease });
  const response = await withAdminDbRequest(
    new Request("https://control.example/v1/registry/leases/lease-renew-02/renew", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ generation: 3, ttlSeconds: 300 }),
    }),
    db,
  );
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: "lease_generation_conflict" });
  assert.equal(db.calls.length, 0);
});

test("releases an active lease with one guarded transition and one event", async () => {
  const lease = {
    lease_id: "lease-release-02", worker_id: "runner-01", job_id: "job-123",
    status: "active", generation: 5, issued_at: "2026-12-22T06:00:00.000Z",
    renewed_at: null, expires_at: "2099-01-01T00:00:00.000Z",
    released_at: null, expired_at: null, revoked_at: null,
  };
  const released = { ...lease, status: "released", released_at: "2026-12-22T06:10:00.000Z" };
  const db = leaseLifecycleDb({ lease, afterBatchLease: released, changes: [1, 1] });
  const response = await withAdminDbRequest(
    new Request("https://control.example/v1/registry/leases/lease-release-02/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ generation: 5 }),
    }),
    db,
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).lease.status, "released");
  assert.match(db.calls[0].sql, /status='released'/);
  assert.equal(db.calls[1].args[2], "lease_released");
});


import { validateWorkerHeartbeat } from "../services/control-plane/worker-registry-api.mjs";

test("accepts a valid persistent host heartbeat bound to the credential worker identity", () => {
  assert.equal(validateWorkerHeartbeat(validHostHeartbeat, "runner-01"), null);
});

test("rejects a heartbeat that tries to claim another host identity", () => {
  assert.equal(validateWorkerHeartbeat({ ...validHostHeartbeat, hostId: "other-host" }, "runner-01"),
    "host_identity_mismatch");
});

test("rejects missing, duplicate, or invalid host heartbeat fields", () => {
  assert.equal(validateWorkerHeartbeat(null, "runner-01"), "invalid_body");
  assert.equal(validateWorkerHeartbeat({ ...validHostHeartbeat, extra: "x" }, "runner-01"), "invalid_body");
  assert.equal(validateWorkerHeartbeat({ ...validHostHeartbeat, sequence: 0 }, "runner-01"), "invalid_sequence");
  assert.equal(validateWorkerHeartbeat({ ...validHostHeartbeat, bootId: "bad" }, "runner-01"), "invalid_boot_id");
  assert.equal(validateWorkerHeartbeat({ ...validHostHeartbeat, agentVersion: "latest" }, "runner-01"), "invalid_agent_version");
});

test("rejects unsafe or inconsistent health metrics", () => {
  assert.equal(validateWorkerHeartbeat({
    ...validHostHeartbeat,
    health: { ...validHostHeartbeat.health, memoryAvailableBytes: 2048 },
  }, "runner-01"), "invalid_health");
  assert.equal(validateWorkerHeartbeat({
    ...validHostHeartbeat,
    health: { ...validHostHeartbeat.health, unexpected: true },
  }, "runner-01"), "invalid_health");
  assert.equal(validateWorkerHeartbeat({
    ...validHostHeartbeat,
    health: { ...validHostHeartbeat.health, load1m: -1 },
  }, "runner-01"), "invalid_health");
});

test("heartbeat database update is monotonic and records the host lease expiry", async () => {
  const { response, db } = await withHeartbeatRequest([1, 1, 1]);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.workerId, "runner-01");
  assert.equal(body.heartbeatSequence, 1);
  assert.equal(typeof body.heartbeatAt, "string");
  assert.equal(typeof body.hostLeaseExpiresAt, "string");
  assert.match(db.calls[0].sql, /heartbeat_sequence</);
  assert.match(db.calls[0].sql, /host_lease_expires_at/);
  assert.match(db.calls[0].sql, /heartbeat_sequence</);
  assert.match(db.calls[0].sql, /host_lease_expires_at/);
});


test("rejects a stale host heartbeat sequence without reviving its lease", async () => {
  const { response, db } = await withHeartbeatRequest(
    [0, 0, 0],
    { ...validHostHeartbeat, sequence: 1 },
    { state: "ready", revoked_at: null, heartbeat_sequence: 1 },
  );
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: "heartbeat_sequence_conflict" });
  assert.equal(db.calls.length, 3);
});

test("an expired host-presence lease cannot receive a new compute job lease", async () => {
  const worker = {
    worker_id: "runner-01", state: "ready", max_concurrency: 2, revoked_at: null,
    host_lease_expires_at: "2020-01-01T00:00:00.000Z",
  };
  const db = leaseLifecycleDb({ worker, changes: [0, 0, 0, 0] });
  const response = await withAdminDbRequest(
    new Request("https://control.example/v1/registry/leases", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workerId: "runner-01", jobId: "job-stale-host", ttlSeconds: 300 }),
    }),
    db,
  );
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: "worker_heartbeat_expired" });
});


async function withHostWorkerRequest({ path, token, body, activeCredential, pendingCredential, batchChanges = [] }) {
  const tokenHash = await hashWorkerToken(token);
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      return {
        sql, args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("FROM compute_worker_credentials c JOIN compute_workers")) {
            if (activeCredential && activeCredential.token_hash === tokenHash) return activeCredential;
            return null;
          }
          if (sql.includes("FROM compute_workers w WHERE w.pending_token_hash")) {
            if (pendingCredential && pendingCredential.token_hash === tokenHash) return pendingCredential;
            return null;
          }
          if (sql.includes("FROM compute_workers WHERE worker_id=?")) {
            return {
              worker_id: "runner-01", state: "ready", revoked_at: null,
              heartbeat_sequence: 1, host_lease_expires_at: "2099-01-01T00:00:00.000Z",
            };
          }
          return null;
        },
      };
    },
    async batch(statements) {
      calls.push(...statements.map(statement => ({ sql: statement.sql, args: statement.args })));
      return statements.map((statement, index) => ({
        success: true, meta: { changes: batchChanges[index] ?? 1 },
      }));
    },
  };
  const response = await handleWorkerRegistryRequest(
    new Request("https://control.example" + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { STATE_DB: db },
  );
  return { response, db };
}

test("host can stage a replacement credential without revoking its active credential", async () => {
  const oldToken = "swk_" + "A".repeat(43);
  const oldHash = await hashWorkerToken(oldToken);
  const { response, db } = await withHostWorkerRequest({
    path: "/v1/registry/workers/runner-01/credentials/rotate",
    token: oldToken,
    activeCredential: {
      credential_id: "credential-active-01",
      token_hash: oldHash,
      worker_id: "runner-01",
      scopes_json: '{"heartbeat":true}',
      state: "ready",
      revoked_at: null,
      pending: 0,
    },
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.workerId, "runner-01");
  assert.equal(body.activation, "next_successful_heartbeat");
  assert.match(body.credential, /^swk_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(body.credential, oldToken);
  assert.equal(db.calls.length, 2);
  assert.match(db.calls[0].sql, /SET pending_credential_id=\?,pending_token_hash=\?,pending_expires_at=\?/);
  assert.match(db.calls[0].sql, /EXISTS \(SELECT 1 FROM compute_worker_credentials/);
  assert.match(db.calls[1].sql, /INSERT INTO compute_worker_events/);
  assert.equal(db.calls[1].args[2], "worker_credential_rotation_pending");
  assert.doesNotMatch(db.calls[0].sql, /SET revoked_at/);
});

test("new pending credential is promoted only after its first valid heartbeat", async () => {
  const pendingToken = "swk_" + "B".repeat(43);
  const pendingHash = await hashWorkerToken(pendingToken);
  const { response, db } = await withHostWorkerRequest({
    path: "/v1/registry/heartbeat",
    token: pendingToken,
    body: { ...validHostHeartbeat, sequence: 2 },
    pendingCredential: {
      credential_id: "credential-pending-02",
      token_hash: pendingHash,
      worker_id: "runner-01",
      scopes_json: '{"heartbeat":true}',
      state: "ready",
      revoked_at: null,
      pending: 1,
    },
    batchChanges: [1, 1, 1, 1, 1, 1],
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.workerId, "runner-01");
  assert.equal(body.heartbeatSequence, 2);
  assert.equal(body.credentialRotated, true);
  assert.equal(db.calls.length, 6);
  assert.match(db.calls[0].sql, /UPDATE compute_worker_credentials SET revoked_at/);
  assert.match(db.calls[1].sql, /INSERT INTO compute_worker_credentials/);
  assert.match(db.calls[1].sql, /pending_token_hash/);
  assert.match(db.calls[2].sql, /pending_credential_id=NULL/);
  assert.match(db.calls[3].sql, /UPDATE compute_worker_credentials SET last_used_at/);
  assert.match(db.calls[4].sql, /INSERT INTO compute_worker_events/);
  assert.equal(db.calls[4].args[2], "worker_credential_rotated");
  assert.match(db.calls[5].sql, /heartbeat/);
});

test("a failed pending-token activation does not return successful rotation", async () => {
  const pendingToken = "swk_" + "C".repeat(43);
  const pendingHash = await hashWorkerToken(pendingToken);
  const { response, db } = await withHostWorkerRequest({
    path: "/v1/registry/heartbeat",
    token: pendingToken,
    body: { ...validHostHeartbeat, sequence: 2 },
    pendingCredential: {
      credential_id: "credential-pending-03",
      token_hash: pendingHash,
      worker_id: "runner-01",
      scopes_json: '{"heartbeat":true}',
      state: "ready",
      revoked_at: null,
      pending: 1,
    },
    batchChanges: [0, 0, 0, 0, 0, 0],
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: "credential_rotation_conflict" });
  assert.equal(db.calls.length, 6);
});


test("admin inventory exposes host presence, lease time and health without credentials", async () => {
  const auth = await makeAdminAuth();
  const activeExpiry = new Date(Date.now() + 60_000).toISOString();
  const expiredExpiry = new Date(Date.now() - 10_000).toISOString();
  let query = "";
  const db = {
    prepare(sql) {
      query = sql;
      return {
        async all() {
          return {
            results: [
              {
                worker_id: "ubuntu-active-01",
                display_name: "Persistent Ubuntu",
                runtime: "ubuntu-time-host-agent",
                os_arch: "linux-x64",
                software_version: "0.1.0",
                max_concurrency: 1,
                state: "ready",
                last_heartbeat_at: new Date().toISOString(),
                created_at: "2027-01-01T00:00:00.000Z",
                updated_at: new Date().toISOString(),
                host_boot_id: "7e9c2f20-ecdd-4ec4-84f4-19981ea31111",
                heartbeat_sequence: 9,
                agent_version: "0.1.0",
                health_json: '{"state":"healthy","load1m":0.25}',
                host_lease_expires_at: activeExpiry,
              },
              {
                worker_id: "ubuntu-expired-01",
                display_name: "Expired Ubuntu",
                runtime: "ubuntu-time-host-agent",
                os_arch: "linux-x64",
                software_version: "0.1.0",
                max_concurrency: 1,
                state: "ready",
                last_heartbeat_at: "2026-12-31T00:00:00.000Z",
                created_at: "2027-01-01T00:00:00.000Z",
                updated_at: "2026-12-31T00:00:00.000Z",
                host_boot_id: "7e9c2f20-ecdd-4ec4-84f4-19981ea31112",
                heartbeat_sequence: 3,
                agent_version: "0.1.0",
                health_json: '{"state":"degraded","load1m":5}',
                host_lease_expires_at: expiredExpiry,
              },
              {
                worker_id: "ubuntu-never-seen-01",
                display_name: "Not Seen Ubuntu",
                runtime: "ubuntu-time-host-agent",
                os_arch: "linux-x64",
                software_version: "0.1.0",
                max_concurrency: 1,
                state: "registered",
                last_heartbeat_at: null,
                created_at: "2027-01-01T00:00:00.000Z",
                updated_at: "2027-01-01T00:00:00.000Z",
                host_boot_id: null,
                heartbeat_sequence: 0,
                agent_version: null,
                health_json: "{}",
                host_lease_expires_at: null,
              },
            ],
          };
        },
      };
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(auth.jwks);
  try {
    const response = await handleWorkerRegistryRequest(
      new Request("https://control.example/v1/registry/workers", {
        method: "GET",
        headers: { authorization: auth.authorization },
      }),
      { ...adminConfig, STATE_DB: db },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.workers[0].hostPresence, "ACTIVE");
    assert.ok(body.workers[0].hostLeaseRemainingSeconds > 0);
    assert.equal(body.workers[0].health.state, "healthy");
    assert.equal(body.workers[1].hostPresence, "EXPIRED");
    assert.equal(body.workers[1].hostLeaseRemainingSeconds, 0);
    assert.equal(body.workers[2].hostPresence, "NOT_SEEN");
    assert.equal(body.workers[2].hostLeaseRemainingSeconds, 0);
    assert.match(query, /host_boot_id/);
    assert.match(query, /host_lease_expires_at/);
    assert.equal(Object.hasOwn(body.workers[0], "token"), false);
    assert.equal(Object.hasOwn(body.workers[0], "token_hash"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
