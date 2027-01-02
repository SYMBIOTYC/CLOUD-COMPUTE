import test from "node:test";
import assert from "node:assert/strict";
import broker from "../services/browser-session/broker.mjs";
import { webcrypto, createHash } from "node:crypto";
import {
  isSessionExpired,
  runnerOidcOptions,
  controllerOidcOptions,
  validateCreateSessionBody,
  validateTestSeedBody,
  validateHeartbeatBody,
  sessionCreateFailureStatus,
} from "../services/browser-session/broker.mjs";

test("session creation validator accepts a bounded TTL and UUID idempotency key", () => {
  assert.equal(validateCreateSessionBody({
    ttlSeconds: 900,
    idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
  }), null);
});

test("session creation rejects unknown fields and excessive TTL", () => {
  assert.equal(validateCreateSessionBody({
    ttlSeconds: 21600,
    idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
  }), null);
  assert.equal(validateCreateSessionBody({
    ttlSeconds: 21601,
    idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
  }), "invalid_ttl");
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
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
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
  assert.equal(sessionCreateFailureStatus({ error: "user_session_limit" }), 429);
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


test("controller OIDC is pinned to the CI/CD orchestrator workflow", () => {
  const base = {
    SESSION_CONTROLLER_OIDC_AUDIENCE: "symbiotyc-browser-session-broker",
    SESSION_CONTROLLER_GITHUB_REPOSITORY: "vladleopold/ci-cd",
    SESSION_CONTROLLER_GITHUB_WORKFLOW_REF: "vladleopold/ci-cd/.github/workflows/ubuntu-browser-session.yml@refs/heads/main",
    SESSION_CONTROLLER_GITHUB_SUBJECT: "repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main",
    SESSION_CONTROLLER_GITHUB_REPOSITORY_ID: "1309750444",
  };
  assert.deepEqual(controllerOidcOptions(base), {
    audience: base.SESSION_CONTROLLER_OIDC_AUDIENCE,
    repository: base.SESSION_CONTROLLER_GITHUB_REPOSITORY,
    ref: "refs/heads/main",
    workflowRef: base.SESSION_CONTROLLER_GITHUB_WORKFLOW_REF,
    subject: base.SESSION_CONTROLLER_GITHUB_SUBJECT,
    repositoryId: base.SESSION_CONTROLLER_GITHUB_REPOSITORY_ID,
    allowedEvents: ["workflow_dispatch"],
  });
  assert.equal(controllerOidcOptions({ ...base, SESSION_CONTROLLER_GITHUB_SUBJECT: undefined }), null);
});

test("controller session creation rejects requests without the exact CI/CD OIDC identity", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/controller-create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ttlSeconds: 21600,
      idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    }),
  }), {
    SESSION_STORE: {},
    SESSION_CONTROLLER_OIDC_AUDIENCE: "symbiotyc-browser-session-broker",
    SESSION_CONTROLLER_GITHUB_REPOSITORY: "vladleopold/ci-cd",
    SESSION_CONTROLLER_GITHUB_WORKFLOW_REF: "vladleopold/ci-cd/.github/workflows/ubuntu-browser-session.yml@refs/heads/main",
    SESSION_CONTROLLER_GITHUB_SUBJECT: "repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main",
    SESSION_CONTROLLER_GITHUB_REPOSITORY_ID: "1309750444",
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized_controller");
});

test("pinned CI/CD controller OIDC can enqueue a six-hour session", async () => {
  const now = Math.floor(Date.now() / 1000);
  const pair = await webcrypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "controller-test-key" });
  const payload = encode({
    iss: "https://token.actions.githubusercontent.com",
    aud: "symbiotyc-browser-session-broker",
    sub: "repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main",
    repository: "vladleopold/ci-cd",
    repository_id: 1309750444,
    ref: "refs/heads/main",
    workflow_ref: "vladleopold/ci-cd/.github/workflows/ubuntu-browser-session.yml@refs/heads/main",
    event_name: "workflow_dispatch",
    iat: now - 5,
    nbf: now - 5,
    exp: now + 300,
  });
  const signingInput = header + "." + payload;
  const signature = await webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(signingInput),
  );
  const token = signingInput + "." + Buffer.from(signature).toString("base64url");
  const jwks = { keys: [{ ...jwk, kid: "controller-test-key", alg: "RS256", use: "sig" }] };

  let stored;
  const storeStub = {
    async fetch(request) {
      stored = await request.json();
      return new Response(JSON.stringify({
        ok: true,
        record: {
          id: stored.id,
          status: "queued",
          ttlSeconds: stored.ttlSeconds,
          expiresAt: new Date(Date.now() + 900000).toISOString(),
        },
        reused: false,
      }), { status: 201, headers: { "content-type": "application/json" } });
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.equal(String(url), "https://token.actions.githubusercontent.com/.well-known/jwks");
    return new Response(JSON.stringify(jwks), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/controller-create", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ttlSeconds: 21600,
        idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
      }),
    }), {
      SESSION_STORE: {
        idFromName: () => "browser-session-registry",
        get: () => storeStub,
      },
      SESSION_CONTROLLER_OIDC_AUDIENCE: "symbiotyc-browser-session-broker",
      SESSION_CONTROLLER_GITHUB_REPOSITORY: "vladleopold/ci-cd",
      SESSION_CONTROLLER_GITHUB_WORKFLOW_REF: "vladleopold/ci-cd/.github/workflows/ubuntu-browser-session.yml@refs/heads/main",
      SESSION_CONTROLLER_GITHUB_SUBJECT: "repo:vladleopold@8667483/ci-cd@1309750444:ref:refs/heads/main",
      SESSION_CONTROLLER_GITHUB_REPOSITORY_ID: "1309750444",
    });
    assert.equal(response.status, 202);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.session.status, "queued");
    assert.equal(result.session.ttlSeconds, 21600);
    assert.equal(stored.ttlSeconds, 21600);
    assert.match(stored.userKey, /^[0-9a-f]{64}$/);
  } finally {
    globalThis.fetch = originalFetch;
  }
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


test("session admission remains disabled unless both creation and admission gates are enabled", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ttlSeconds: 600,
      idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    }),
  }), { SESSION_STORE: {}, SESSION_CREATE_ENABLED: "true", SESSION_ADMISSION_ENABLED: "false" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "session_creation_disabled");
});

test("session creation rejects requests without a verified Cloudflare Access user", async () => {
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ttlSeconds: 600,
      idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    }),
  }), {
    SESSION_STORE: {},
    SESSION_CREATE_ENABLED: "true",
    SESSION_ADMISSION_ENABLED: "true",
    SESSION_ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
    SESSION_ACCESS_AUDIENCE: "test-audience",
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "authentication_required");
});


test("verified Access user can enqueue with the stored owner represented only by a hash", async () => {
  const teamDomain = "https://broker-test.cloudflareaccess.com";
  const audience = "browser-session-test-audience";
  const now = Math.floor(Date.now() / 1000);
  const pair = await webcrypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const publicJwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "broker-test-key" });
  const payload = encode({
    iss: teamDomain,
    aud: audience,
    sub: "access-user-verified-42",
    email: "verified@example.com",
    iat: now - 5,
    nbf: now - 5,
    exp: now + 300,
  });
  const signed = header + "." + payload;
  const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signed));
  const token = signed + "." + Buffer.from(signature).toString("base64url");
  const jwks = { keys: [{ ...publicJwk, kid: "broker-test-key", alg: "RS256", use: "sig" }] };

  const originalFetch = globalThis.fetch;
  let stored;
  const stub = {
    async fetch(request) {
      stored = await request.json();
      return new Response(JSON.stringify({
        ok: true,
        record: { id: stored.id, status: "queued", expiresAt: new Date(Date.now() + 600000).toISOString() },
        reused: false,
      }), { status: 201, headers: { "content-type": "application/json" } });
    },
  };
  globalThis.fetch = async url => {
    assert.equal(String(url), teamDomain + "/cdn-cgi/access/certs");
    return new Response(JSON.stringify(jwks), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-access-jwt-assertion": token,
        "cf-connecting-ip": "203.0.113.44",
        origin: "https://spineanimator.github.io",
      },
      body: JSON.stringify({
        ttlSeconds: 600,
        idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
      }),
    }), {
      SESSION_STORE: { idFromName: () => "registry", get: () => stub },
      SESSION_CREATE_ENABLED: "true",
      SESSION_ADMISSION_ENABLED: "true",
      SESSION_ACCESS_TEAM_DOMAIN: teamDomain,
      SESSION_ACCESS_AUDIENCE: audience,
      SESSION_CORS_ORIGINS: "https://spineanimator.github.io",
    });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://spineanimator.github.io");
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    const result = await response.clone().json();
    assert.equal("userKey" in result.session, false);
    const expectedUserKey = createHash("sha256").update("cloudflare-access:access-user-verified-42").digest("hex");
    assert.equal(stored.userKey, expectedUserKey);
    assert.equal(stored.ttlSeconds, 600);
    assert.equal(stored.idempotencyKey, "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61");
    assert.equal("email" in stored, false);
    assert.equal("subject" in stored, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("GET session endpoint bootstraps Access login and returns no user details", async () => {
  const denied = await broker.fetch(new Request("https://api.symbiotyc.net/v1/browser-sessions"), {
    SESSION_STORE: {},
    SESSION_ACCESS_TEAM_DOMAIN: "https://broker-test.cloudflareaccess.com",
    SESSION_ACCESS_AUDIENCE: "browser-session-test-audience",
  });
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error, "authentication_required");

  const teamDomain = "https://broker-test.cloudflareaccess.com";
  const audience = "browser-session-test-audience";
  const now = Math.floor(Date.now() / 1000);
  const pair = await webcrypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "bootstrap-test-key" });
  const payload = encode({
    iss: teamDomain, aud: audience, sub: "bootstrap-user-42",
    email: "verified@example.com", iat: now - 5, nbf: now - 5, exp: now + 300,
  });
  const signed = header + "." + payload;
  const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signed));
  const token = signed + "." + Buffer.from(signature).toString("base64url");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    keys: [{ ...jwk, kid: "bootstrap-test-key", alg: "RS256", use: "sig" }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const response = await broker.fetch(new Request("https://api.symbiotyc.net/v1/browser-sessions", {
      headers: {
        "cf-access-jwt-assertion": token,
        origin: "https://symbiotyc.net",
      },
    }), {
      SESSION_STORE: {},
      SESSION_ACCESS_TEAM_DOMAIN: teamDomain,
      SESSION_ACCESS_AUDIENCE: audience,
      SESSION_CORS_ORIGINS: "https://symbiotyc.net",
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://symbiotyc.net");
    assert.deepEqual(await response.json(), { ok: true, authenticated: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("session status response omits the private user ownership hash", async () => {
  const session = {
    id: "11111111-1111-4111-8111-111111111111",
    userKey: "a".repeat(64),
    status: "queued",
    ttlSeconds: 600,
  };
  const storeStub = {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/sessions/11111111-1111-4111-8111-111111111111") {
        return new Response(JSON.stringify({ ok: true, session: { ...session } }));
      }
      if (url.pathname === "/sessions/claim") {
        return new Response(JSON.stringify({ ok: true, session: { ...session } }));
      }
      return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
    },
  };
  const env = {
    SESSION_STORE: { idFromName: () => "registry", get: () => storeStub },
    SESSION_OIDC_AUDIENCE: "symbiotyc-browser-session-broker",
    SESSION_GITHUB_REPOSITORY: "SYMBIOTYC/UBUNTU-RUNNER",
    SESSION_GITHUB_WORKFLOW_REF: "SYMBIOTYC/UBUNTU-RUNNER/.github/workflows/linux-browser-desktop.yml@refs/heads/main",
    SESSION_GITHUB_SUBJECT: "repo:SYMBIOTYC@312847722/UBUNTU-RUNNER@1520372582:ref:refs/heads/main",
  };
  const statusResponse = await broker.fetch(new Request(`https://broker.example/v1/browser-sessions/${session.id}`), env);
  assert.equal(statusResponse.status, 200);
  const statusBody = await statusResponse.json();
  assert.equal("userKey" in statusBody.session, false);
});
