import test from "node:test";
import assert from "node:assert/strict";
import {
  constantTimeEqual,
  isSessionExpired,
  validateCreateSessionBody,
  validateHeartbeatBody,
  runnerDispatchInputs,
} from "../services/browser-session/broker.mjs";

test("session creation accepts only bounded TTL and UUID idempotency key", () => {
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

test("constant time token comparison rejects unequal lengths and values", () => {
  assert.equal(constantTimeEqual("a".repeat(40), "a".repeat(40)), true);
  assert.equal(constantTimeEqual("a".repeat(40), "b".repeat(40)), false);
  assert.equal(constantTimeEqual("short", "longer"), false);
});

test("session expiry is deterministic and fails closed for invalid timestamps", () => {
  assert.equal(isSessionExpired("2026-12-31T10:00:00.000Z", Date.parse("2026-12-31T10:00:00.000Z")), true);
  assert.equal(isSessionExpired("2026-12-31T10:01:00.000Z", Date.parse("2026-12-31T10:00:00.000Z")), false);
  assert.equal(isSessionExpired("invalid", Date.now()), true);
});


test("runner dispatch includes the bounded session expiry and TTL", () => {
  assert.deepEqual(runnerDispatchInputs(
    "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    900,
    "2026-12-31T13:25:00.000Z",
  ), {
    session_id: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    ttl_seconds: "900",
    expires_at: "2026-12-31T13:25:00.000Z",
  });
  assert.throws(() => runnerDispatchInputs("bad-id", 900, "2026-12-31T13:25:00.000Z"));
  assert.throws(() => runnerDispatchInputs(
    "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61",
    86400,
    "2026-12-31T13:25:00.000Z",
  ));
});
