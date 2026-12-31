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

const create = (id, idempotencyKey) => new Request("https://store.internal/sessions/create", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id, idempotencyKey, ttlSeconds: 600 }),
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
      ttlSeconds: 99999,
    }),
  }));
  assert.equal(invalid.status, 400);
  assert.equal((await store.fetch(new Request("https://store.internal/unknown"))).status, 404);
});
