import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { verifyGitHubActionsOidc } from "../services/control-plane/github-oidc.mjs";

const EXPECTED = {
  audience: "symbiotyc-cloud-control-plane",
  repository: "SYMBIOTYC/CLOUD-COMPUTE",
  ref: "refs/heads/main",
  workflowRef: "SYMBIOTYC/CLOUD-COMPUTE/.github/workflows/linux-ci.yml@refs/heads/main",
};

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

async function signedToken(overrides = {}, keyPair) {
  const keys = keyPair || await webcrypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await webcrypto.subtle.exportKey("jwk", keys.publicKey);
  jwk.kid = "test-key";
  const now = 1796280000;
  const claims = {
    iss: "https://token.actions.githubusercontent.com",
    aud: EXPECTED.audience,
    sub: "repo:SYMBIOTYC/CLOUD-COMPUTE:ref:refs/heads/main",
    repository: EXPECTED.repository,
    ref: EXPECTED.ref,
    workflow_ref: EXPECTED.workflowRef,
    event_name: "push",
    iat: now - 10,
    nbf: now - 10,
    exp: now + 300,
    ...overrides,
  };
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" }));
  const payload = base64url(JSON.stringify(claims));
  const signingInput = header + "." + payload;
  const signature = await webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keys.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return {
    token: signingInput + "." + Buffer.from(signature).toString("base64url"),
    jwks: { keys: [jwk] },
    keys,
    claims,
  };
}

test("accepts a correctly signed GitHub Actions token for the exact repo, ref and workflow", async () => {
  const signed = await signedToken();
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), true);
});

test("rejects a token from another repository", async () => {
  const signed = await signedToken({ repository: "attacker/other", sub: "repo:attacker/other:ref:refs/heads/main" });
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("rejects a token from a non-protected ref", async () => {
  const signed = await signedToken({ ref: "refs/pull/123/merge", sub: "repo:SYMBIOTYC/CLOUD-COMPUTE:ref:refs/pull/123/merge" });
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("rejects a token issued to another workflow", async () => {
  const signed = await signedToken({ workflow_ref: "SYMBIOTYC/CLOUD-COMPUTE/.github/workflows/other.yml@refs/heads/main" });
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("pins the numeric repository id when configured", async () => {
  const signed = await signedToken({ repository_id: 1309750444 });
  assert.equal(await verifyGitHubActionsOidc(signed.token, {
    ...EXPECTED,
    repositoryId: 1309750444,
    jwks: signed.jwks,
    cryptoImpl: webcrypto,
    nowSeconds: 1796280000,
  }), true);
  assert.equal(await verifyGitHubActionsOidc(signed.token, {
    ...EXPECTED,
    repositoryId: 999999,
    jwks: signed.jwks,
    cryptoImpl: webcrypto,
    nowSeconds: 1796280000,
  }), false);
});

test("enforces an explicitly restricted OIDC event allowlist", async () => {
  const pushed = await signedToken({ event_name: "push" });
  assert.equal(await verifyGitHubActionsOidc(pushed.token, {
    ...EXPECTED,
    allowedEvents: ["workflow_dispatch"],
    jwks: pushed.jwks,
    cryptoImpl: webcrypto,
    nowSeconds: 1796280000,
  }), false);

  const dispatched = await signedToken({ event_name: "workflow_dispatch" });
  assert.equal(await verifyGitHubActionsOidc(dispatched.token, {
    ...EXPECTED,
    allowedEvents: ["workflow_dispatch"],
    jwks: dispatched.jwks,
    cryptoImpl: webcrypto,
    nowSeconds: 1796280000,
  }), true);
});

test("rejects expired tokens", async () => {
  const signed = await signedToken({ exp: 1796279999 });
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("rejects malformed not-before NumericDate claims", async () => {
  const signed = await signedToken({ nbf: "not-a-timestamp" });
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("rejects string-valued issued-at and expiry claims", async () => {
  const signed = await signedToken({ iat: "1796279990" });
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
  const other = await signedToken({ exp: "1796280300" });
  assert.equal(await verifyGitHubActionsOidc(other.token, { ...EXPECTED, jwks: other.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("rejects a not-before claim that is at or after expiry", async () => {
  const signed = await signedToken({ nbf: 1796280030, exp: 1796280020 });
  assert.equal(await verifyGitHubActionsOidc(signed.token, { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("rejects a modified signature", async () => {
  const signed = await signedToken();
  const parts = signed.token.split(".");
  parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  assert.equal(await verifyGitHubActionsOidc(parts.join("."), { ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000 }), false);
});

test("accepts GitHub's immutable repository-id subject when explicitly configured", async () => {
  const immutableSubject = "repo:SYMBIOTYC@312847722/CLOUD-COMPUTE@1474308141:ref:refs/heads/main";
  const signed = await signedToken({ sub: immutableSubject });
  assert.equal(await verifyGitHubActionsOidc(signed.token, {
    ...EXPECTED,
    subject: immutableSubject,
    jwks: signed.jwks,
    cryptoImpl: webcrypto,
    nowSeconds: 1796280000,
  }), true);
});

test("rejects a GitHub immutable subject that does not match the configured repository identity", async () => {
  const actualSubject = "repo:SYMBIOTYC@312847722/CLOUD-COMPUTE@1474308141:ref:refs/heads/main";
  const signed = await signedToken({ sub: actualSubject });
  assert.equal(await verifyGitHubActionsOidc(signed.token, {
    ...EXPECTED,
    subject: "repo:SYMBIOTYC@312847722/CLOUD-COMPUTE@999999999:ref:refs/heads/main",
    jwks: signed.jwks,
    cryptoImpl: webcrypto,
    nowSeconds: 1796280000,
  }), false);
});

test("accepts a correctly signed scheduled runner token", async () => {
  const signed = await signedToken({ event_name: "schedule" });
  assert.equal(await verifyGitHubActionsOidc(signed.token, {
    ...EXPECTED, jwks: signed.jwks, cryptoImpl: webcrypto, nowSeconds: 1796280000,
  }), true);
});
