import { verifyGitHubActionsOidc } from "../control-plane/github-oidc.mjs";

const RUNNER_REPOSITORY = "vladleopold/ci-cd";
const RUNNER_WORKFLOW = "linux-browser-desktop.yml";
const RUNNER_REF = "main";
const SESSION_STATES = new Set(["queued", "running", "stopping", "stopped", "failed"]);

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  },
});

export function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}

export function validateCreateSessionBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).length !== 2
      || !Object.hasOwn(body, "ttlSeconds")
      || !Object.hasOwn(body, "idempotencyKey")) return "invalid_body";
  if (!Number.isInteger(body.ttlSeconds) || body.ttlSeconds < 60 || body.ttlSeconds > 3600) return "invalid_ttl";
  if (typeof body.idempotencyKey !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.idempotencyKey)) {
    return "invalid_idempotency_key";
  }
  return null;
}

export function validateHeartbeatBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).length !== 2
      || !Object.hasOwn(body, "runId") || !Object.hasOwn(body, "state")) return "invalid_body";
  if (!Number.isSafeInteger(body.runId) || body.runId < 1) return "invalid_run_id";
  if (!["running", "stopping", "stopped", "failed"].includes(body.state)) return "invalid_state";
  return null;
}

export function isSessionExpired(expiresAt, nowMs = Date.now()) {
  const expiry = Date.parse(expiresAt);
  return !Number.isFinite(expiry) || expiry <= nowMs;
}

function bearer(request) {
  const value = request.headers.get("authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7) : "";
}

function adminAuthorized(request, env) {
  return typeof env.SESSION_API_TOKEN === "string"
    && env.SESSION_API_TOKEN.length >= 40
    && constantTimeEqual(bearer(request), env.SESSION_API_TOKEN);
}

async function runnerAuthorized(request, env) {
  if (!env.SESSION_OIDC_AUDIENCE || !env.SESSION_GITHUB_REPOSITORY || !env.SESSION_GITHUB_WORKFLOW_REF) return false;
  return verifyGitHubActionsOidc(bearer(request), {
    audience: env.SESSION_OIDC_AUDIENCE,
    repository: env.SESSION_GITHUB_REPOSITORY,
    ref: "refs/heads/main",
    workflowRef: env.SESSION_GITHUB_WORKFLOW_REF,
  });
}

function sessionView(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    workflowRunId: row.workflow_run_id ? Number(row.workflow_run_id) : null,
    lastHeartbeatAt: row.last_heartbeat_at,
  };
}

async function dispatchRunner(env, sessionId) {
  if (!env.GITHUB_DISPATCH_TOKEN || env.GITHUB_DISPATCH_TOKEN.length < 20) {
    throw new Error("runner_dispatch_not_configured");
  }
  const response = await fetch(
    `https://api.github.com/repos/${RUNNER_REPOSITORY}/actions/workflows/${RUNNER_WORKFLOW}/dispatches`,
    {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "symbiotyc-browser-session-broker",
      },
      body: JSON.stringify({ ref: RUNNER_REF, inputs: { session_id: sessionId } }),
    },
  );
  if (response.status !== 204) throw new Error(`runner_dispatch_failed_${response.status}`);
}

export async function handleBrowserSessionRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/browser-sessions")) return null;
  if (!env.SESSIONS_DB) return json({ ok: false, error: "session_database_unavailable" }, 503);

  if (request.method === "POST" && url.pathname === "/v1/browser-sessions") {
    if (!adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateCreateSessionBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    if (!env.GITHUB_DISPATCH_TOKEN) return json({ ok: false, error: "runner_dispatch_not_configured" }, 503);

    const existing = await env.SESSIONS_DB.prepare(
      "SELECT * FROM browser_sessions WHERE idempotency_key=? LIMIT 1",
    ).bind(body.idempotencyKey).first();
    if (existing) return json({ ok: true, session: sessionView(existing), reused: true });

    const now = new Date();
    const id = crypto.randomUUID();
    const expiresAt = new Date(now.getTime() + body.ttlSeconds * 1000).toISOString();
    await env.SESSIONS_DB.prepare(
      "INSERT INTO browser_sessions (id,idempotency_key,status,created_at,expires_at) VALUES (?,?, 'queued', ?, ?)",
    ).bind(id, body.idempotencyKey, now.toISOString(), expiresAt).run();

    try {
      await dispatchRunner(env, id);
    } catch (error) {
      await env.SESSIONS_DB.prepare(
        "UPDATE browser_sessions SET status='failed',last_error_code='dispatch_failed' WHERE id=? AND status='queued'",
      ).bind(id).run();
      return json({ ok: false, error: error.message === "runner_dispatch_not_configured"
        ? "runner_dispatch_not_configured" : "runner_dispatch_failed" }, 502);
    }
    const created = await env.SESSIONS_DB.prepare(
      "SELECT * FROM browser_sessions WHERE id=? LIMIT 1",
    ).bind(id).first();
    return json({ ok: true, session: sessionView(created), reused: false }, 202);
  }

  const match = url.pathname.match(/^\/v1\/browser-sessions\/([0-9a-f-]{36})(?:\/(heartbeat|stop))?$/i);
  if (!match) return json({ ok: false, error: "not_found" }, 404);
  const [, id, action] = match;

  if (request.method === "GET" && !action) {
    if (!adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    const row = await env.SESSIONS_DB.prepare("SELECT * FROM browser_sessions WHERE id=? LIMIT 1").bind(id).first();
    if (!row) return json({ ok: false, error: "session_not_found" }, 404);
    if (row.status !== "stopped" && row.status !== "failed" && isSessionExpired(row.expires_at)) {
      await env.SESSIONS_DB.prepare(
        "UPDATE browser_sessions SET status='stopped',stopped_at=? WHERE id=? AND status IN ('queued','running','stopping')",
      ).bind(new Date().toISOString(), id).run();
      row.status = "stopped";
    }
    return json({ ok: true, session: sessionView(row) });
  }

  if (request.method === "POST" && action === "heartbeat") {
    if (!await runnerAuthorized(request, env)) return json({ ok: false, error: "unauthorized_runner" }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateHeartbeatBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    const now = new Date().toISOString();
    const row = await env.SESSIONS_DB.prepare("SELECT * FROM browser_sessions WHERE id=? LIMIT 1").bind(id).first();
    if (!row) return json({ ok: false, error: "session_not_found" }, 404);
    if (row.status === "stopped" || row.status === "failed" || isSessionExpired(row.expires_at)) {
      return json({ ok: false, error: "session_not_active" }, 409);
    }
    await env.SESSIONS_DB.prepare(
      "UPDATE browser_sessions SET status=?,workflow_run_id=?,last_heartbeat_at=?,started_at=COALESCE(started_at,?) WHERE id=?",
    ).bind(body.state, String(body.runId), now, body.state === "running" ? now : null, id).run();
    const updated = await env.SESSIONS_DB.prepare("SELECT * FROM browser_sessions WHERE id=? LIMIT 1").bind(id).first();
    return json({ ok: true, session: sessionView(updated) });
  }

  if (request.method === "POST" && action === "stop") {
    if (!adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    const row = await env.SESSIONS_DB.prepare("SELECT * FROM browser_sessions WHERE id=? LIMIT 1").bind(id).first();
    if (!row) return json({ ok: false, error: "session_not_found" }, 404);
    if (row.status !== "stopped" && row.status !== "failed") {
      await env.SESSIONS_DB.prepare(
        "UPDATE browser_sessions SET status='stopping' WHERE id=? AND status IN ('queued','running','stopping')",
      ).bind(id).run();
    }
    return json({ ok: true, sessionId: id, stopRequested: true, cancellation: "pending_runner_cancellation_integration" }, 202);
  }

  return json({ ok: false, error: "method_not_allowed" }, 405);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, {
      status: 204,
      headers: { "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "authorization,content-type", "access-control-max-age": "600", "vary": "Origin" },
    });
    const response = await handleBrowserSessionRequest(request, env);
    return response || json({ ok: false, error: "not_found" }, 404);
  },
};
