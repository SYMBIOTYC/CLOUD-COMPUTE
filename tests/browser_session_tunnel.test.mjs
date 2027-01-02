import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import broker from "../services/browser-session/broker.mjs";
import { tunnelOidcOptions } from "../services/browser-session/broker.mjs";

const EXPECTED = {
  SESSION_TUNNEL_OIDC_AUDIENCE: "symbiotyc-desktop-tunnel-token",
  SESSION_GITHUB_REPOSITORY: "SYMBIOTYC/UBUNTU-RUNNER",
  SESSION_GITHUB_REPOSITORY_ID: "1520372582",
  SESSION_GITHUB_WORKFLOW_REF: "SYMBIOTYC/UBUNTU-RUNNER/.github/workflows/linux-browser-desktop.yml@refs/heads/main",
  SESSION_GITHUB_SUBJECT: "repo:SYMBIOTYC@312847722/UBUNTU-RUNNER@1520372582:ref:refs/heads/main",
};

let keyPair;
let jwks;

async function prepareKey() {
  if (keyPair) return;
  keyPair = await webcrypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const publicKey = await webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
  jwks = { keys: [{ ...publicKey, kid: "desktop-tunnel-test-key", alg: "RS256", use: "sig" }] };
}

async function makeToken(overrides = {}) {
  await prepareKey();
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "desktop-tunnel-test-key" });
  const claims = {
    iss: "https://token.actions.githubusercontent.com",
    aud: EXPECTED.SESSION_TUNNEL_OIDC_AUDIENCE,
    sub: EXPECTED.SESSION_GITHUB_SUBJECT,
    repository: EXPECTED.SESSION_GITHUB_REPOSITORY,
    repository_id: Number(EXPECTED.SESSION_GITHUB_REPOSITORY_ID),
    ref: "refs/heads/main",
    workflow_ref: EXPECTED.SESSION_GITHUB_WORKFLOW_REF,
    event_name: "workflow_dispatch",
    iat: now - 5,
    nbf: now - 5,
    exp: now + 300,
    ...overrides,
  };
  const payload = encode(claims);
  const signingInput = header + "." + payload;
  const signature = await webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return signingInput + "." + Buffer.from(signature).toString("base64url");
}

test("desktop tunnel OIDC pins immutable Runner identity and manual dispatch only", () => {
  assert.deepEqual(tunnelOidcOptions(EXPECTED), {
    audience: EXPECTED.SESSION_TUNNEL_OIDC_AUDIENCE,
    repository: EXPECTED.SESSION_GITHUB_REPOSITORY,
    repositoryId: EXPECTED.SESSION_GITHUB_REPOSITORY_ID,
    ref: "refs/heads/main",
    workflowRef: EXPECTED.SESSION_GITHUB_WORKFLOW_REF,
    subject: EXPECTED.SESSION_GITHUB_SUBJECT,
    allowedEvents: ["workflow_dispatch"],
  });
  assert.equal(tunnelOidcOptions({ ...EXPECTED, SESSION_GITHUB_REPOSITORY_ID: undefined }), null);
});

test("desktop tunnel token endpoint rejects missing and invalid OIDC credentials", async () => {
  const env = { ...EXPECTED, SESSION_STORE: {}, DESKTOP_TUNNEL_TOKEN: "test-secret" };
  const missing = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/tunnel-token", {
    method: "POST",
  }), env);
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).error, "unauthorized_tunnel_request");

  const malformed = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/tunnel-token", {
    method: "POST",
    headers: { authorization: "Bearer not-a-jwt" },
  }), env);
  assert.equal(malformed.status, 401);
});

test("desktop tunnel token endpoint returns the secret only to the exact signed Runner identity", async () => {
  const token = await makeToken();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.equal(String(url), "https://token.actions.githubusercontent.com/.well-known/jwks");
    return new Response(JSON.stringify(jwks), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/tunnel-token", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    }), {
      ...EXPECTED,
      SESSION_STORE: {},
      DESKTOP_TUNNEL_TOKEN: "test-secret-tunnel-value",
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.token, "test-secret-tunnel-value");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("desktop tunnel token endpoint rejects a valid Runner JWT from another workflow event", async () => {
  const token = await makeToken({ event_name: "schedule" });
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/tunnel-token", {
    method: "POST",
    headers: { authorization: "Bearer " + token },
  }), {
    ...EXPECTED,
    SESSION_STORE: {},
    DESKTOP_TUNNEL_TOKEN: "test-secret-tunnel-value",
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized_tunnel_request");
});

test("desktop tunnel token endpoint fails closed when the secret is not configured", async () => {
  const token = await makeToken();
  const response = await broker.fetch(new Request("https://broker.example/v1/browser-sessions/tunnel-token", {
    method: "POST",
    headers: { authorization: "Bearer " + token },
  }), { ...EXPECTED, SESSION_STORE: {} });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "tunnel_token_unavailable");
});
