import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { verifyCloudflareAccessJwt } from "../services/browser-session/cloudflare-access.mjs";

const now = Math.floor(Date.now() / 1000);
const teamDomain = "https://example-team.cloudflareaccess.com";
const audience = "browser-session-admission-aud";
const encoder = new TextEncoder();
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");

async function fixture(overrides = {}, signingKey) {
  const keys = await webcrypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const publicJwk = await webcrypto.subtle.exportKey("jwk", keys.publicKey);
  const kid = "access-test-key";
  const header = encode({ alg: "RS256", typ: "JWT", kid });
  const claims = {
    iss: teamDomain,
    aud: audience,
    sub: "access-user-123",
    email: "user@example.com",
    iat: now - 10,
    nbf: now - 10,
    exp: now + 300,
    ...overrides,
  };
  const payload = encode(claims);
  const data = encoder.encode(header + "." + payload);
  const signature = new Uint8Array(await webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey || keys.privateKey,
    data,
  ));
  const token = header + "." + payload + "." + Buffer.from(signature).toString("base64url");
  return { token, jwks: { keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] }, keys };
}

const options = jwks => ({
  teamDomain,
  audience,
  jwks,
  nowSeconds: now,
  cryptoImpl: webcrypto,
  fetchImpl: async () => new Response(JSON.stringify(jwks), {
    status: 200,
    headers: { "content-type": "application/json" },
  }),
});

test("Cloudflare Access accepts a valid user JWT and returns stable identity", async () => {
  const f = await fixture();
  const identity = await verifyCloudflareAccessJwt(f.token, options(f.jwks));
  assert.deepEqual(identity, { subject: "access-user-123", email: "user@example.com" });
});

test("Cloudflare Access rejects missing and malformed tokens", async () => {
  assert.equal(await verifyCloudflareAccessJwt("", options({ keys: [] })), null);
  assert.equal(await verifyCloudflareAccessJwt("not-a-jwt", options({ keys: [] })), null);
});

test("Cloudflare Access rejects wrong issuer and audience", async () => {
  for (const claims of [{ iss: "https://attacker.cloudflareaccess.com" }, { aud: "another-app" }]) {
    const f = await fixture(claims);
    assert.equal(await verifyCloudflareAccessJwt(f.token, options(f.jwks)), null);
  }
});

test("Cloudflare Access rejects expired, future and stale identities", async () => {
  for (const claims of [
    { exp: now - 1 },
    { nbf: now + 120 },
    { iat: now + 120 },
    { iat: now - 25 * 60 * 60 },
  ]) {
    const f = await fixture(claims);
    assert.equal(await verifyCloudflareAccessJwt(f.token, options(f.jwks)), null);
  }
});

test("Cloudflare Access requires a human subject and email", async () => {
  for (const claims of [{ sub: "" }, { email: undefined }, { email: "invalid" }]) {
    const f = await fixture(claims);
    assert.equal(await verifyCloudflareAccessJwt(f.token, options(f.jwks)), null);
  }
});

test("Cloudflare Access rejects unknown keys and forged signatures", async () => {
  const f = await fixture();
  assert.equal(await verifyCloudflareAccessJwt(f.token, options({ keys: [] })), null);
  const other = await webcrypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const forged = await fixture({}, other.privateKey);
  assert.equal(await verifyCloudflareAccessJwt(forged.token, options(f.jwks)), null);
});

test("Cloudflare Access fails closed when configuration is absent or unsafe", async () => {
  const f = await fixture();
  assert.equal(await verifyCloudflareAccessJwt(f.token, { ...options(f.jwks), teamDomain: "" }), null);
  assert.equal(await verifyCloudflareAccessJwt(f.token, { ...options(f.jwks), teamDomain: "http://evil.example" }), null);
  assert.equal(await verifyCloudflareAccessJwt(f.token, { ...options(f.jwks), audience: "" }), null);
});
