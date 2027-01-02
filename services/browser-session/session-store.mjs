const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha256 = /^[0-9a-f]{64}$/i;
const terminal = new Set(["stopped", "failed"]);
const MAX_QUEUED_SESSIONS = 5;
const MAX_ACTIVE_SESSIONS_PER_USER = 2;
const MAX_CREATES_PER_WINDOW = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;

export function validCreateRecord(input) {
  return input && typeof input === "object"
    && typeof input.id === "string" && uuid.test(input.id)
    && typeof input.idempotencyKey === "string" && uuid.test(input.idempotencyKey)
    && typeof input.clientKey === "string" && sha256.test(input.clientKey)
    && typeof input.userKey === "string" && sha256.test(input.userKey)
    && Number.isInteger(input.ttlSeconds) && input.ttlSeconds >= 60 && input.ttlSeconds <= 21600;
}

export function expired(record, now = Date.now()) {
  const at = Date.parse(record?.expiresAt);
  return !Number.isFinite(at) || at <= now;
}

export function validTestSeedRecord(input) {
  return input && typeof input === "object"
    && typeof input.id === "string" && uuid.test(input.id)
    && Number.isSafeInteger(input.runId) && input.runId >= 1
    && Number.isSafeInteger(input.runAttempt) && input.runAttempt >= 1
    && Number.isInteger(input.ttlSeconds) && input.ttlSeconds >= 60 && input.ttlSeconds <= 600;
}

export class BrowserSessionStore {
  constructor(state) {
    this.state = state;
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/sessions/test-seed") {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
      if (!validTestSeedRecord(body)) return json({ ok: false, error: "invalid_test_seed" }, 400);
      const result = await this.storage.transaction(async txn => {
        const runKey = `test-run:${body.runId}:${body.runAttempt}`;
        const existingId = await txn.get(runKey);
        if (existingId) {
          const existing = await txn.get(`session:${existingId}`);
          if (existing && !terminal.has(existing.status) && !expired(existing)) {
            return { session: existing, reused: true };
          }
        }
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        const session = {
          id: body.id,
          status: "starting",
          createdAt: now,
          claimedAt: now,
          // Queued requests expire after 15 minutes; the requested TTL starts on claim.
          expiresAt: new Date(nowMs + 15 * 60 * 1000).toISOString(),
          ttlSeconds: body.ttlSeconds,
          startedAt: null,
          stoppedAt: null,
          workflowRunId: body.runId,
          runAttempt: body.runAttempt,
          lastHeartbeatAt: null,
          testOnly: true,
        };
        await txn.put(`session:${session.id}`, session);
        await txn.put(runKey, session.id);
        return { session, reused: false };
      });
      return json({ ok: true, ...result }, result.reused ? 200 : 201);
    }

    if (request.method === "POST" && url.pathname === "/sessions/create") {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
      if (!validCreateRecord(body)) return json({ ok: false, error: "invalid_create" }, 400);
      const result = await this.storage.transaction(async txn => {
        const idemKey = `idempotency:${body.userKey}:${body.idempotencyKey}`;
        const existingId = await txn.get(idemKey);
        if (existingId) {
          const existing = await txn.get(`session:${existingId}`);
          if (existing && !expired(existing)) return { record: existing, reused: true };
        }

        const nowMs = Date.now();
        const rateKey = `rate:${body.clientKey}`;
        const userRateKey = `user-rate:${body.userKey}`;
        const rate = await txn.get(rateKey);
        const userRate = await txn.get(userRateKey);
        const currentRate = rate && nowMs - rate.windowStartedAt < RATE_WINDOW_MS
          ? rate
          : { windowStartedAt: nowMs, count: 0 };
        const currentUserRate = userRate && nowMs - userRate.windowStartedAt < RATE_WINDOW_MS
          ? userRate
          : { windowStartedAt: nowMs, count: 0 };
        if (currentRate.count >= MAX_CREATES_PER_WINDOW) {
          return { error: "rate_limited", retryAfterSeconds: Math.ceil((currentRate.windowStartedAt + RATE_WINDOW_MS - nowMs) / 1000) };
        }
        if (currentUserRate.count >= MAX_CREATES_PER_WINDOW) {
          return { error: "rate_limited", retryAfterSeconds: Math.ceil((currentUserRate.windowStartedAt + RATE_WINDOW_MS - nowMs) / 1000) };
        }

        const records = await txn.list({ prefix: "session:" });
        const values = [...records.values()];
        const activeForUser = values.filter(record => record.userKey === body.userKey
          && ["queued", "starting", "running", "stopping"].includes(record.status)
          && !expired(record));
        if (activeForUser.length >= MAX_ACTIVE_SESSIONS_PER_USER) return { error: "user_session_limit" };
        const queued = values.filter(record => record.status === "queued" && !expired(record));
        if (queued.length >= MAX_QUEUED_SESSIONS) return { error: "queue_full" };

        const now = new Date(nowMs).toISOString();
        const record = {
          id: body.id,
          userKey: body.userKey,
          status: "queued",
          createdAt: now,
          expiresAt: new Date(nowMs + body.ttlSeconds * 1000).toISOString(),
          startedAt: null,
          stoppedAt: null,
          workflowRunId: null,
          lastHeartbeatAt: null,
        };
        currentRate.count += 1;
        currentUserRate.count += 1;
        await txn.put(rateKey, currentRate);
        await txn.put(userRateKey, currentUserRate);
        await txn.put(`session:${record.id}`, record);
        await txn.put(idemKey, record.id);
        return { record, reused: false };
      });
      if (result.error) return json({ ok: false, error: result.error, retryAfterSeconds: result.retryAfterSeconds }, 429);
      return json({ ok: true, ...result }, result.reused ? 200 : 201);
    }

    if (request.method === "POST" && url.pathname === "/sessions/claim") {
      const result = await this.storage.transaction(async txn => {
        const records = await txn.list({ prefix: "session:" });
        const queued = [...records.values()]
          .filter(record => record.status === "queued" && !expired(record))
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        const record = queued[0];
        if (!record) return { session: null };
        record.status = "starting";
        const claimedAt = Date.now();
        record.claimedAt = new Date(claimedAt).toISOString();
        const requestedTtl = Number.isInteger(record.ttlSeconds) ? record.ttlSeconds : 3600;
        record.expiresAt = new Date(claimedAt + requestedTtl * 1000).toISOString();
        await txn.put(`session:${record.id}`, record);
        return { session: record };
      });
      return json({ ok: true, ...result });
    }

    const match = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})(?:\/(heartbeat|stop|fail))?$/i);
    if (!match) return json({ ok: false, error: "not_found" }, 404);
    const [, id, action] = match;

    if (request.method === "GET" && !action) {
      const record = await this.storage.get(`session:${id}`);
      if (!record) return json({ ok: false, error: "session_not_found" }, 404);
      if (!terminal.has(record.status) && expired(record)) {
        record.status = "stopped";
        record.stoppedAt = new Date().toISOString();
        await this.storage.put(`session:${id}`, record);
      }
      return json({ ok: true, session: record });
    }

    if (request.method === "POST" && action === "heartbeat") {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
      if (!Number.isSafeInteger(body?.runId) || body.runId < 1
          || !["running", "stopping", "stopped", "failed"].includes(body?.state)) {
        return json({ ok: false, error: "invalid_heartbeat" }, 400);
      }
      const result = await this.storage.transaction(async txn => {
        const key = `session:${id}`;
        const record = await txn.get(key);
        if (!record) return { error: "session_not_found", status: 404 };
        if (terminal.has(record.status) || expired(record)) return { error: "session_not_active", status: 409 };
        const now = new Date().toISOString();
        record.status = body.state;
        record.workflowRunId = body.runId;
        record.lastHeartbeatAt = now;
        if (body.state === "running" && !record.startedAt) record.startedAt = now;
        if (body.state === "stopped" || body.state === "failed") record.stoppedAt = now;
        await txn.put(key, record);
        return { session: record };
      });
      if (result.error) return json({ ok: false, error: result.error }, result.status);
      return json({ ok: true, session: result.session });
    }

    if (request.method === "POST" && action === "fail") {
      const result = await this.storage.transaction(async txn => {
        const key = `session:${id}`;
        const record = await txn.get(key);
        if (!record) return { error: "session_not_found", status: 404 };
        if (!terminal.has(record.status)) {
          record.status = "failed";
          record.stoppedAt = new Date().toISOString();
          await txn.put(key, record);
        }
        return { sessionId: id, status: record.status };
      });
      if (result.error) return json({ ok: false, error: result.error }, result.status);
      return json({ ok: true, ...result });
    }

    if (request.method === "POST" && action === "stop") {
      const result = await this.storage.transaction(async txn => {
        const key = `session:${id}`;
        const record = await txn.get(key);
        if (!record) return { error: "session_not_found", status: 404 };
        if (!terminal.has(record.status)) {
          record.status = "stopping";
          await txn.put(key, record);
        }
        return { sessionId: id, stopRequested: true };
      });
      if (result.error) return json({ ok: false, error: result.error }, result.status);
      return json({ ok: true, ...result }, 202);
    }

    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
}
