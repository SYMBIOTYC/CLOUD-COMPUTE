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
