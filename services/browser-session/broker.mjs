import { verifyGitHubActionsOidc } from "../control-plane/github-oidc.mjs";
import { BrowserSessionStore } from "./session-store.mjs";

export { BrowserSessionStore };

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  },
});

function configuredOrigins(env) {
  return new Set((env.SESSION_CORS_ORIGINS || "")
    .split(",")
    .map(origin => origin.trim())
    .filter(Boolean));
}

function corsResponse(request, response, env) {
  const origin = request.headers.get("origin");
  const headers = new Headers(response.headers);
  headers.append("vary", "Origin");
  if (origin) {
    if (!configuredOrigins(env).has(origin)) {
      return json({ ok: false, error: "origin_not_allowed" }, 403);
    }
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-methods", "GET,POST,OPTIONS");
    headers.set("access-control-allow-headers", "authorization,content-type");
    headers.set("access-control-max-age", "600");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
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

export function validateTestSeedBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).length !== 3
      || !Object.hasOwn(body, "runId")
      || !Object.hasOwn(body, "runAttempt")
      || !Object.hasOwn(body, "ttlSeconds")) return "invalid_body";
  if (!Number.isSafeInteger(body.runId) || body.runId < 1) return "invalid_run_id";
  if (!Number.isSafeInteger(body.runAttempt) || body.runAttempt < 1) return "invalid_run_attempt";
  if (!Number.isInteger(body.ttlSeconds) || body.ttlSeconds < 60 || body.ttlSeconds > 600) return "invalid_ttl";
  return null;
}

export function sessionCreateFailureStatus(result) {
  if (result?.error === "queue_full" || result?.error === "rate_limited") return 429;
  return Number.isInteger(result?.status) ? result.status : 503;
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

export function runnerOidcOptions(env) {
  if (!env.SESSION_OIDC_AUDIENCE
      || !env.SESSION_GITHUB_REPOSITORY
      || !env.SESSION_GITHUB_WORKFLOW_REF
      || !env.SESSION_GITHUB_SUBJECT) return null;
  return {
    audience: env.SESSION_OIDC_AUDIENCE,
    repository: env.SESSION_GITHUB_REPOSITORY,
    ref: "refs/heads/main",
    workflowRef: env.SESSION_GITHUB_WORKFLOW_REF,
    subject: env.SESSION_GITHUB_SUBJECT,
  };
}


export function controllerOidcOptions(env) {
  if (!env.SESSION_CONTROLLER_OIDC_AUDIENCE
      || !env.SESSION_CONTROLLER_GITHUB_REPOSITORY
      || !env.SESSION_CONTROLLER_GITHUB_WORKFLOW_REF
      || !env.SESSION_CONTROLLER_GITHUB_SUBJECT) return null;
  return {
    audience: env.SESSION_CONTROLLER_OIDC_AUDIENCE,
    repository: env.SESSION_CONTROLLER_GITHUB_REPOSITORY,
    ref: "refs/heads/main",
    workflowRef: env.SESSION_CONTROLLER_GITHUB_WORKFLOW_REF,
    subject: env.SESSION_CONTROLLER_GITHUB_SUBJECT,
  };
}

async function controllerAuthorized(request, env) {
  const options = controllerOidcOptions(env);
  if (!options) return false;
  return verifyGitHubActionsOidc(bearer(request), options);
}
async function runnerAuthorized(request, env) {
  const options = runnerOidcOptions(env);
  if (!options) return false;
  return verifyGitHubActionsOidc(bearer(request), options);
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

export async function handleBrowserSessionRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/browser-sessions")) return null;
  if (!env.SESSION_STORE) return json({ ok: false, error: "session_store_unavailable" }, 503);

  // Dedicated controller principal; this endpoint is separate from public website creation.
  if (request.method === "POST" && url.pathname === "/v1/browser-sessions/controller") {
    if (env.SESSION_CONTROLLER_CREATE_ENABLED !== "true") {
      return json({ ok: false, error: "controller_creation_disabled" }, 503);
    }
    if (!await controllerAuthorized(request, env)) {
      return json({ ok: false, error: "unauthorized_controller" }, 401);
    }
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateCreateSessionBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    const id = crypto.randomUUID();
    const created = await storeRequest(env, "/sessions/create", "POST", {
      id, idempotencyKey: body.idempotencyKey, ttlSeconds: body.ttlSeconds,
      clientKey: "controller:" + env.SESSION_CONTROLLER_GITHUB_REPOSITORY,
    });
    if (!created.ok) {
      const status = sessionCreateFailureStatus(created);
      const response = json({ ok: false, error: created.error || "session_store_error", retryAfterSeconds: created.retryAfterSeconds }, status);
      if (status === 429 && Number.isInteger(created.retryAfterSeconds)) response.headers.set("retry-after", String(created.retryAfterSeconds));
      return response;
    }
    return json({ ok: true, session: created.record, reused: created.reused }, created.reused ? 200 : 202);
  }

  // Public session creation uses a bounded queue and UUID capability IDs; no static bearer secret.
  if (request.method === "POST" && url.pathname === "/v1/browser-sessions") {
    if (env.SESSION_CREATE_ENABLED !== "true") {
      return json({ ok: false, error: "session_creation_disabled" }, 503);
    }
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateCreateSessionBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    const address = request.headers.get("cf-connecting-ip") || "unknown";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
    const clientKey = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const id = crypto.randomUUID();
    const created = await storeRequest(env, "/sessions/create", "POST", {
      id, idempotencyKey: body.idempotencyKey, ttlSeconds: body.ttlSeconds, clientKey,
    });
    if (!created.ok) {
      const status = sessionCreateFailureStatus(created);
      const response = json({ ok: false, error: created.error || "session_store_error", retryAfterSeconds: created.retryAfterSeconds }, status);
      if (status === 429 && Number.isInteger(created.retryAfterSeconds)) {
        response.headers.set("retry-after", String(created.retryAfterSeconds));
      }
      return response;
    }
    return json({ ok: true, session: created.record, reused: created.reused }, created.reused ? 200 : 202);
  }


  if (request.method === "POST" && url.pathname === "/v1/browser-sessions/test-seed") {
    if (env.SESSION_TEST_SEED_ENABLED !== "true") {
      return json({ ok: false, error: "test_seed_disabled" }, 404);
    }
    if (!await runnerAuthorized(request, env)) return json({ ok: false, error: "unauthorized_runner" }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateTestSeedBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    const result = await storeRequest(env, "/sessions/test-seed", "POST", {
      id: crypto.randomUUID(),
      runId: body.runId,
      runAttempt: body.runAttempt,
      ttlSeconds: body.ttlSeconds,
    });
    if (!result.ok) return json(result, result.status || 503);
    return json({ ok: true, session: result.session, reused: result.reused }, result.reused ? 200 : 201);
  }

  if (request.method === "POST" && url.pathname === "/v1/browser-sessions/claim") {
    if (!await runnerAuthorized(request, env)) return json({ ok: false, error: "unauthorized_runner" }, 401);
    const result = await storeRequest(env, "/sessions/claim", "POST", {});
    return json(result, result.ok ? 200 : 503);
  }

  const match = url.pathname.match(/^\/v1\/browser-sessions\/([0-9a-f-]{36})(?:\/(heartbeat|stop))?$/i);
  if (!match) return json({ ok: false, error: "not_found" }, 404);
  const [, id, action] = match;

  // The unguessable session UUID is the capability for reading/stopping that one session.
  if (request.method === "GET" && !action) {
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
    const result = await storeRequest(env, `/sessions/${id}/stop`, "POST", {});
    return json(result, result.ok ? 202 : result.error === "session_not_found" ? 404 : 503);
  }

  return json({ ok: false, error: "method_not_allowed" }, 405);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin");
    if (request.method === "OPTIONS") {
      if (!origin || !configuredOrigins(env).has(origin)) {
        return json({ ok: false, error: "origin_not_allowed" }, 403);
      }
      return corsResponse(request, new Response(null, { status: 204 }), env);
    }
    if (origin && !configuredOrigins(env).has(origin)) {
      return json({ ok: false, error: "origin_not_allowed" }, 403);
    }
    const response = await handleBrowserSessionRequest(request, env);
    return corsResponse(request, response || json({ ok: false, error: "not_found" }, 404), env);
  },
};
