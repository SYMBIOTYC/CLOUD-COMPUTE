import { verifyGitHubActionsOidc } from "../control-plane/github-oidc.mjs";
import { BrowserSessionStore } from "./session-store.mjs";

export { BrowserSessionStore };

const RUNNER_REPOSITORY = "SYMBIOTYC/CLOUD-COMPUTE";
const RUNNER_WORKFLOW = "ubuntu-browser-desktop.yml";
const RUNNER_REF = "main";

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

export function runnerDispatchInputs(sessionId, ttlSeconds, expiresAt) {
  if (typeof sessionId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || !Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 3600
      || typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error("invalid_runner_dispatch_inputs");
  }
  return {
    session_id: sessionId,
    ttl_seconds: String(ttlSeconds),
    expires_at: expiresAt,
  };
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

function sessionStore(env) {
  if (!env.SESSION_STORE) throw new Error("session_store_unavailable");
  const id = env.SESSION_STORE.idFromName("browser-session-registry");
  return env.SESSION_STORE.get(id);
}

async function storeRequest(env, path, method = "GET", body) {
  const stub = sessionStore(env);
  const response = await stub.fetch(new Request(`https://session-store.internal${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return response.json();
}

async function dispatchRunner(env, sessionId, ttlSeconds, expiresAt) {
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
      body: JSON.stringify({ ref: RUNNER_REF, inputs: runnerDispatchInputs(sessionId, ttlSeconds, expiresAt) }),
    },
  );
  if (response.status !== 204) throw new Error(`runner_dispatch_failed_${response.status}`);
}

export async function handleBrowserSessionRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/browser-sessions")) return null;
  if (!env.SESSION_STORE) return json({ ok: false, error: "session_store_unavailable" }, 503);

  if (request.method === "POST" && url.pathname === "/v1/browser-sessions") {
    if (!adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateCreateSessionBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    if (!env.GITHUB_DISPATCH_TOKEN) return json({ ok: false, error: "runner_dispatch_not_configured" }, 503);

    const id = crypto.randomUUID();
    const created = await storeRequest(env, "/sessions/create", "POST", {
      id, idempotencyKey: body.idempotencyKey, ttlSeconds: body.ttlSeconds,
    });
    if (!created.ok) return json({ ok: false, error: created.error || "session_store_error" }, 503);
    if (created.reused) return json({ ok: true, session: created.record, reused: true });

    try {
      await dispatchRunner(env, id, body.ttlSeconds, created.record.expiresAt);
    } catch (error) {
      await storeRequest(env, `/sessions/${id}/fail`, "POST", {});
      return json({ ok: false, error: error.message === "runner_dispatch_not_configured"
        ? "runner_dispatch_not_configured" : "runner_dispatch_failed" }, 502);
    }
    return json({ ok: true, session: created.record, reused: false }, 202);
  }

  const match = url.pathname.match(/^\/v1\/browser-sessions\/([0-9a-f-]{36})(?:\/(heartbeat|stop))?$/i);
  if (!match) return json({ ok: false, error: "not_found" }, 404);
  const [, id, action] = match;

  if (request.method === "GET" && !action) {
    if (!adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    const result = await storeRequest(env, `/sessions/${id}`);
    return json(result, result.ok ? 200 : result.error === "session_not_found" ? 404 : 503);
  }

  if (request.method === "POST" && action === "heartbeat") {
    if (!await runnerAuthorized(request, env)) return json({ ok: false, error: "unauthorized_runner" }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateHeartbeatBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    const result = await storeRequest(env, `/sessions/${id}/heartbeat`, "POST", body);
    return json(result, result.ok ? 200 : result.error === "session_not_found" ? 404 : result.error === "session_not_active" ? 409 : 503);
  }

  if (request.method === "POST" && action === "stop") {
    if (!adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    const result = await storeRequest(env, `/sessions/${id}/stop`, "POST", {});
    return json(result, result.ok ? 202 : result.error === "session_not_found" ? 404 : 503);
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
