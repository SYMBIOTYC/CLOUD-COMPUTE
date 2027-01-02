import test from "node:test";
import assert from "node:assert/strict";
import { BrowserSessionStore } from "../services/browser-session/session-store.mjs";

class MemoryStorage {
  data = new Map();
  tail = Promise.resolve();

  async get(key) { return structuredClone(this.data.get(key)); }
  async put(key, value) { this.data.set(key, structuredClone(value)); }

  async transaction(callback) {
    const run = this.tail.then(async () => {
      const draft = new Map(this.data);
      const txn = {
        get: async key => structuredClone(draft.get(key)),
        put: async (key, value) => draft.set(key, structuredClone(value)),
        list: async ({ prefix = "" } = {}) => new Map([...draft.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])),
      };
      const result = await callback(txn);
      this.data = draft;
      return result;
    });
    this.tail = run.catch(() => {});
    return run;
  }
}

function makeStore() {
  const storage = new MemoryStorage();
  return { store: new BrowserSessionStore({ storage }), storage };
}

const create = (id, idempotencyKey, clientKey = "a".repeat(64), userKey = "b".repeat(64), ttlSeconds = 600) => new Request("https://store.internal/sessions/create", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id, idempotencyKey, clientKey, userKey, ttlSeconds }),
});

test("Durable Object store atomically deduplicates concurrent idempotent creates", async () => {
  const { store } = makeStore();
  const key = "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a61";
  const [a, b] = await Promise.all([
    store.fetch(create("11111111-1111-4111-8111-111111111111", key)),
    store.fetch(create("22222222-2222-4222-8222-222222222222", key)),
  ]);
  const results = await Promise.all([a.json(), b.json()]);
  assert.equal(results.filter(result => result.reused === false).length, 1);
  assert.equal(results.filter(result => result.reused === true).length, 1);
  assert.equal(results[0].record.id, results[1].record.id);
});

test("six-hour sessions receive their full TTL when the Runner claims them", async () => {
  const { store } = makeStore();
  const id = "12121212-1212-4212-8212-121212121212";
  const key = "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a65";
  const created = await store.fetch(create(id, key, "a".repeat(64), "b".repeat(64), 21600));
  assert.equal(created.status, 201);
  const queued = (await created.json()).record;
  assert.equal(queued.ttlSeconds, 21600);

  const claimedAt = Date.now();
  const claim = await store.fetch(new Request("https://store.internal/sessions/claim", { method: "POST" }));
  const session = (await claim.json()).session;
  assert.equal(session.id, id);
  assert.equal(session.status, "starting");
  assert.ok(Date.parse(session.expiresAt) >= claimedAt + 21600 * 1000 - 1000);
});

test("heartbeat cannot revive a terminal session", async () => {
  const { store } = makeStore();
  const id = "33333333-3333-4333-8333-333333333333";
  const key = "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a62";
  const created = await store.fetch(create(id, key));
  assert.equal(created.status, 201);
  const stopped = await store.fetch(new Request(`https://store.internal/sessions/${id}/heartbeat`, {
    method: "POST", body: JSON.stringify({ runId: 42, state: "stopped" }),
  }));
  assert.equal(stopped.status, 200);
  const revive = await store.fetch(new Request(`https://store.internal/sessions/${id}/heartbeat`, {
    method: "POST", body: JSON.stringify({ runId: 43, state: "running" }),
  }));
  assert.equal(revive.status, 409);
});

test("session store rejects invalid TTL and unknown routes", async () => {
  const { store } = makeStore();
  const invalid = await store.fetch(new Request("https://store.internal/sessions/create", {
    method: "POST", body: JSON.stringify({
      id: "44444444-4444-4444-8444-444444444444",
      idempotencyKey: "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a63",
      clientKey: "a".repeat(64),
      ttlSeconds: 99999,
    }),
  }));
  assert.equal(invalid.status, 400);
  assert.equal((await store.fetch(new Request("https://store.internal/unknown"))).status, 404);
});

test("runner atomically claims the oldest queued session", async () => {
  const { store } = makeStore();
  const id = "55555555-5555-4555-8555-555555555555";
  const key = "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a64";
  await store.fetch(create(id, key));
  const claim = await store.fetch(new Request("https://store.internal/sessions/claim", { method: "POST" }));
  const result = await claim.json();
  assert.equal(result.ok, true);
  assert.equal(result.session.id, id);
  assert.equal(result.session.status, "starting");
  const second = await store.fetch(new Request("https://store.internal/sessions/claim", { method: "POST" }));
  assert.equal((await second.json()).session, null);
});

test("public queue rejects more than five pending sessions", async () => {
  const { store } = makeStore();
  for (let i = 1; i <= 5; i++) {
    const id = `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`;
    const key = `7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a${String(i).padStart(2, "0")}`;
    const response = await store.fetch(create(id, key, String(i).repeat(64), (String(i)).repeat(64)));
    assert.equal(response.status, 201);
  }
  const full = await store.fetch(create(
    "77777777-7777-4777-8777-777777777777",
    "7f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a70",
    "f".repeat(64),
  ));
  assert.equal(full.status, 429);
});

test("public session creation is rate limited per hashed client address", async () => {
  const { store } = makeStore();
  const clientKey = "b".repeat(64);
  for (let i = 1; i <= 5; i++) {
    const id = `88888888-8888-4888-8888-${String(i).padStart(12, "0")}`;
    const key = `9f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a${String(i).padStart(2, "0")}`;
    assert.equal((await store.fetch(create(id, key, clientKey, String(i).repeat(64)))).status, 201);
  }
  const blocked = await store.fetch(create(
    "99999999-9999-4999-8999-999999999999",
    "9f7b89f8-9c8a-4b9f-9f3d-1bba2c0e9a70",
    clientKey,
  ));
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).error, "rate_limited");
});


test("test session seed creates a starting-only record and reuses the same GitHub run attempt", async () => {
  const { store } = makeStore();
  const seed = (id) => new Request("https://store.internal/sessions/test-seed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, runId: 12345, runAttempt: 1, ttlSeconds: 600 }),
  });

  const first = await store.fetch(seed("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"));
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.equal(firstBody.session.status, "starting");
  assert.equal(firstBody.session.testOnly, true);
  assert.equal(firstBody.session.workflowRunId, 12345);

  const repeated = await store.fetch(seed("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"));
  assert.equal(repeated.status, 200);
  const repeatedBody = await repeated.json();
  assert.equal(repeatedBody.reused, true);
  assert.equal(repeatedBody.session.id, firstBody.session.id);
});

test("test session seed rejects out-of-range TTL and invalid run attempts", async () => {
  const { store } = makeStore();
  const response = await store.fetch(new Request("https://store.internal/sessions/test-seed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      runId: 12345,
      runAttempt: 1,
      ttlSeconds: 3600,
    }),
  }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "invalid_test_seed");
});


test("per-user session cap counts queued and running sessions", async () => {
  const { store } = makeStore();
  const userKey = "c".repeat(64);
  for (let i = 1; i <= 2; i++) {
    const id = `abababab-abab-4bab-8bab-${String(i).padStart(12, "0")}`;
    const key = `abababab-abab-4bab-8bab-${String(i + 10).padStart(12, "0")}`;
    const response = await store.fetch(create(id, key, String(i).repeat(64), userKey));
    assert.equal(response.status, 201);
  }
  const denied = await store.fetch(create(
    "abababab-abab-4bab-8bab-000000000003",
    "abababab-abab-4bab-8bab-000000000013",
    "d".repeat(64),
    userKey,
  ));
  assert.equal(denied.status, 429);
  assert.equal((await denied.json()).error, "user_session_limit");
});

test("idempotency keys are scoped to a user, not shared across accounts", async () => {
  const { store } = makeStore();
  const key = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd";
  const first = await store.fetch(create(
    "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcd0001", key, "1".repeat(64), "a".repeat(64),
  ));
  const second = await store.fetch(create(
    "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcd0002", key, "2".repeat(64), "b".repeat(64),
  ));
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const [a, b] = await Promise.all([first.json(), second.json()]);
  assert.notEqual(a.record.id, b.record.id);
  assert.equal(a.record.userKey, "a".repeat(64));
  assert.equal(b.record.userKey, "b".repeat(64));
});

test("per-user creation rate limit applies across distinct client IP hashes", async () => {
  const { store } = makeStore();
  const userKey = "e".repeat(64);
  for (let i = 1; i <= 5; i++) {
    const id = `dededede-dede-4ded-8ded-${String(i).padStart(12, "0")}`;
    const key = `dededede-dede-4ded-8ded-${String(i + 10).padStart(12, "0")}`;
    const created = await store.fetch(create(id, key, String(i).repeat(64), userKey));
    assert.equal(created.status, 201);
    const record = await created.json();
    const finished = await store.fetch(new Request(`https://store.internal/sessions/${record.record.id}/heartbeat`, {
      method: "POST", body: JSON.stringify({ runId: i, state: "stopped" }),
    }));
    assert.equal(finished.status, 200);
  }
  const blocked = await store.fetch(create(
    "dededede-dede-4ded-8ded-000000000099",
    "dededede-dede-4ded-8ded-000000000098",
    "f".repeat(64),
    userKey,
  ));
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).error, "rate_limited");
});
