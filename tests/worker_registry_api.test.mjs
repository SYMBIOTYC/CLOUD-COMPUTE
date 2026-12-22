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


test("rejects heartbeat credentials belonging to a worker revoked at the worker level", async () => {
  const { isWorkerCredentialActive } = await import("../services/control-plane/worker-registry-api.mjs");
  assert.equal(isWorkerCredentialActive({ state: "ready", revoked_at: null }), true);
  assert.equal(isWorkerCredentialActive({ state: "draining", revoked_at: null }), true);
  assert.equal(isWorkerCredentialActive({ state: "revoked", revoked_at: null }), false);
  assert.equal(isWorkerCredentialActive({ state: "ready", revoked_at: "2026-12-22T00:00:00.000Z" }), false);
});
