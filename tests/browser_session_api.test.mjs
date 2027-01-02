import test from "node:test";
import assert from "node:assert/strict";
import broker from "../services/browser-session/broker.mjs";
import {
  isSessionExpired,
  runnerOidcOptions,
  validateCreateSessionBody,
  validateTestSeedBody,
  validateHeartbeatBody,
  sessionCreateFailureStatus,
  controllerOidcOptions,
} from "../services/browser-session/broker.mjs";

test("session creation accepts bounded TTL and UUID idempotency key without a bearer token", () => {
  assert.equal(validateCreateSessionBody({
    ttlSeconds: 900,
    idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
  }), null);
});

test("session creation rejects unknown fields and excessive TTL", () => {
  assert.equal(validateCreateSessionBody({
    ttlSeconds: 900,
    idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    workflow: "arbitrary.yml",
  }), "invalid_body");
  assert.equal(validateCreateSessionBody({
    ttlSeconds: 86400,
    idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
  }), "invalid_ttl");
});

test("session heartbeat requires a bounded run id and known state", () => {
  assert.equal(validateHeartbeatBody({ runId: 123456789, state: "running" }), null);
  assert.equal(validateHeartbeatBody({ runId: "123", state: "running" }), "invalid_run_id");
  assert.equal(validateHeartbeatBody({ runId: 123456789, state: "connected" }), "invalid_state");
});

test("session expiry fails closed for invalid timestamps", () => {
  assert.equal(isSessionExpired("2026-12-31T10:00:00.000Z", Date.parse("2026-12-31T10:00:00.000Z")), true);
  assert.equal(isSessionExpired("2026-12-31T10:01:00.000Z", Date.parse("2026-12-31T10:00:00.000Z")), false);
  assert.equal(isSessionExpired("invalid", Date.now()), true);
});

test("CORS preflight allows only an explicitly configured website origin", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions", {
    method: "OPTIONS",
    headers: { origin: "https://spineanimator.github.io" },
  }), {
    SESSION_CORS_ORIGINS: "https://spineanimator.github.io,https://symbiotyc.github.io",
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://spineanimator.github.io");
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
});

test("CORS preflight rejects an origin outside the configured allowlist", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example" },
  }), {
    SESSION_CORS_ORIGINS: "https://spineanimator.github.io,https://symbiotyc.github.io",
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("public session creation maps queue and rate limits to HTTP 429", () => {
  assert.equal(sessionCreateFailureStatus({ error: "queue_full" }), 429);
  assert.equal(sessionCreateFailureStatus({ error: "rate_limited", retryAfterSeconds: 900 }), 429);
  assert.equal(sessionCreateFailureStatus({ error: "session_store_error" }), 503);
});

test("public session creation is disabled unless explicitly enabled", async () => {
  for (const enabled of [undefined, "false"]) {
    const env = { SESSION_STORE: {}, SESSION_CREATE_ENABLED: enabled };
    const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ttlSeconds: 600,
        idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
      }),
    }), env);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "session_creation_disabled");
  }
});


test("Runner OIDC requires the exact immutable repository subject", () => {
  const base = {
    SESSION_OIDC_AUDIENCE: "symbiotyc-browser-session-broker",
    SESSION_GITHUB_REPOSITORY: "vladleopold/ci-cd",
    SESSION_GITHUB_WORKFLOW_REF: "vladleopold/ci-cd/.github/workflows/linux-browser-desktop.yml@refs/heads/main",
  };
  assert.equal(runnerOidcOptions(base), null);
  const subject = "repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main";
  assert.deepEqual(runnerOidcOptions({ ...base, SESSION_GITHUB_SUBJECT: subject }), {
    audience: base.SESSION_OIDC_AUDIENCE,
    repository: base.SESSION_GITHUB_REPOSITORY,
    ref: "refs/heads/main",
    workflowRef: base.SESSION_GITHUB_WORKFLOW_REF,
    subject,
  });
});


test("test session seed accepts only a bounded TTL and positive runner identifiers", () => {
  assert.equal(validateTestSeedBody({ runId: 123, runAttempt: 1, ttlSeconds: 600 }), null);
  assert.equal(validateTestSeedBody({ runId: 0, runAttempt: 1, ttlSeconds: 600 }), "invalid_run_id");
  assert.equal(validateTestSeedBody({ runId: 123, runAttempt: 0, ttlSeconds: 600 }), "invalid_run_attempt");
  assert.equal(validateTestSeedBody({ runId: 123, runAttempt: 1, ttlSeconds: 3600 }), "invalid_ttl");
  assert.equal(validateTestSeedBody({ runId: 123, runAttempt: 1, ttlSeconds: 600, extra: true }), "invalid_body");
});

test("test session seed stays disabled unless an explicit feature flag is enabled", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/test-seed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runId: 123, runAttempt: 1, ttlSeconds: 600 }),
  }), { SESSION_TEST_SEED_ENABLED: "false", SESSION_STORE: {} });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, "test_seed_disabled");
});

test("test session seed requires the pinned Runner OIDC identity", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/test-seed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runId: 123, runAttempt: 1, ttlSeconds: 600 }),
  }), { SESSION_TEST_SEED_ENABLED: "true", SESSION_STORE: {} });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized_runner");
});


test("controller OIDC options are separate from the Runner identity", () => {
  const base = {
    SESSION_CONTROLLER_OIDC_AUDIENCE: "symbiotyc-browser-session-controller",
    SESSION_CONTROLLER_GITHUB_REPOSITORY: "vladleopold/ci-cd",
    SESSION_CONTROLLER_GITHUB_WORKFLOW_REF: "vladleopold/ci-cd/.github/workflows/browser-session-controller.yml@refs/heads/main",
    SESSION_CONTROLLER_GITHUB_SUBJECT: "repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main",
  };
  assert.deepEqual(controllerOidcOptions(base), {
    audience: base.SESSION_CONTROLLER_OIDC_AUDIENCE,
    repository: base.SESSION_CONTROLLER_GITHUB_REPOSITORY,
    ref: "refs/heads/main",
    workflowRef: base.SESSION_CONTROLLER_GITHUB_WORKFLOW_REF,
    subject: base.SESSION_CONTROLLER_GITHUB_SUBJECT,
  });
  assert.equal(controllerOidcOptions({ ...base, SESSION_CONTROLLER_GITHUB_WORKFLOW_REF: "" }), null);
});

test("controller session creation is rejected without controller OIDC", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/controller", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ttlSeconds: 600,
      idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    }),
  }), {
    SESSION_STORE: {},
    SESSION_CONTROLLER_CREATE_ENABLED: "true",
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized_controller");
});

test("controller session creation remains disabled unless explicitly enabled", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/controller", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ttlSeconds: 600,
      idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    }),
  }), { SESSION_STORE: {}, SESSION_CONTROLLER_CREATE_ENABLED: "false" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "controller_creation_disabled");
});
