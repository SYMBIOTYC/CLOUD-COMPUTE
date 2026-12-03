import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  generateWorkerCredential,
  hashWorkerToken,
  isWorkerToken,
  parseBearerToken,
  verifyWorkerToken,
} from "../services/worker-registry/auth.mjs";

test("generates a high-entropy worker token and stores only its SHA-256 hash", async () => {
  const credential = await generateWorkerCredential(webcrypto);
  assert.match(credential.token, /^swk_[A-Za-z0-9_-]{43}$/);
  assert.match(credential.tokenHash, /^[0-9a-f]{64}$/);
  assert.notEqual(credential.token, credential.tokenHash);
});

test("hashing is deterministic for the same token", async () => {
  const token = "swk_A".padEnd(47, "B");
  const first = await hashWorkerToken(token, webcrypto);
  const second = await hashWorkerToken(token, webcrypto);
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);
});

test("verifies a token against its hash and rejects a modified token", async () => {
  const credential = await generateWorkerCredential(webcrypto);
  assert.equal(await verifyWorkerToken(credential.token, credential.tokenHash, webcrypto), true);
  const modified = credential.token.slice(0, -1) + (credential.token.endsWith("A") ? "B" : "A");
  assert.equal(await verifyWorkerToken(modified, credential.tokenHash, webcrypto), false);
});

test("rejects malformed worker tokens before hashing", async () => {
  assert.equal(isWorkerToken(""), false);
  assert.equal(isWorkerToken("Bearer swk_invalid"), false);
  assert.equal(await verifyWorkerToken("bad", "a".repeat(64), webcrypto), false);
  assert.equal(await verifyWorkerToken("swk_" + "A".repeat(43), "bad-hash", webcrypto), false);
});

test("parses Bearer credentials case-insensitively and rejects other schemes", () => {
  const token = "swk_" + "A".repeat(43);
  assert.equal(parseBearerToken("Bearer " + token), token);
  assert.equal(parseBearerToken("bearer " + token), token);
  assert.equal(parseBearerToken("Basic " + token), null);
  assert.equal(parseBearerToken("Bearer"), null);
  assert.equal(parseBearerToken(null), null);
});
