import { verifyGitHubActionsOidc } from "../control-plane/github-oidc.mjs";
import { BrowserSessionStore } from "./session-store.mjs";
import { verifyCloudflareAccessJwt } from "./cloudflare-access.mjs";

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
    headers.set("access-control-allow-credentials", "true");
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
  if (!Number.isInteger(body.ttlSeconds) || body.ttlSeconds < 60 || body.ttlSeconds > 21600) return "invalid_ttl";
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
  if (["queue_full", "rate_limited", "user_session_limit"].includes(result?.error)) return 429;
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

export function tunnelOidcOptions(env) {
  if (!env.SESSION_TUNNEL_OIDC_AUDIENCE
      || !env.SESSION_GITHUB_REPOSITORY
      || !env.SESSION_GITHUB_WORKFLOW_REF
      || !env.SESSION_GITHUB_SUBJECT
      || !env.SESSION_GITHUB_REPOSITORY_ID) return null;
  return {
    audience: env.SESSION_TUNNEL_OIDC_AUDIENCE,
    repository: env.SESSION_GITHUB_REPOSITORY,
    repositoryId: env.SESSION_GITHUB_REPOSITORY_ID,
    ref: "refs/heads/main",
    workflowRef: env.SESSION_GITHUB_WORKFLOW_REF,
    subject: env.SESSION_GITHUB_SUBJECT,
    allowedEvents: ["workflow_dispatch"],
  };
}

async function runnerAuthorized(request, env) {
  const options = runnerOidcOptions(env);
  if (!options) return false;
  return verifyGitHubActionsOidc(bearer(request), options);
}

async function tunnelAuthorized(request, env) {
  const options = tunnelOidcOptions(env);
  if (!options) return false;
  return verifyGitHubActionsOidc(bearer(request), options);
}

export function controllerOidcOptions(env) {
  if (!env.SESSION_CONTROLLER_OIDC_AUDIENCE
      || !env.SESSION_CONTROLLER_GITHUB_REPOSITORY
      || !env.SESSION_CONTROLLER_GITHUB_WORKFLOW_REF
      || !env.SESSION_CONTROLLER_GITHUB_SUBJECT
      || !env.SESSION_CONTROLLER_GITHUB_REPOSITORY_ID) return null;
  return {
    audience: env.SESSION_CONTROLLER_OIDC_AUDIENCE,
    repository: env.SESSION_CONTROLLER_GITHUB_REPOSITORY,
    ref: "refs/heads/main",
    workflowRef: env.SESSION_CONTROLLER_GITHUB_WORKFLOW_REF,
    subject: env.SESSION_CONTROLLER_GITHUB_SUBJECT,
    repositoryId: env.SESSION_CONTROLLER_GITHUB_REPOSITORY_ID,
    allowedEvents: ["workflow_dispatch"],
  };
}

async function controllerAuthorized(request, env) {
  const options = controllerOidcOptions(env);
  if (!options) return false;
  return verifyGitHubActionsOidc(bearer(request), options);
}

async function browserUserIdentity(request, env) {
  if (!env.SESSION_ACCESS_TEAM_DOMAIN || !env.SESSION_ACCESS_AUDIENCE) {
    return { error: "session_admission_unconfigured", status: 503 };
  }
  const accessToken = request.headers.get("cf-access-jwt-assertion") || "";
  if (!accessToken) return { error: "authentication_required", status: 401 };
  const identity = await verifyCloudflareAccessJwt(accessToken, {
    teamDomain: env.SESSION_ACCESS_TEAM_DOMAIN,
    audience: env.SESSION_ACCESS_AUDIENCE,
  });
  return identity ? { identity } : { error: "invalid_access_identity", status: 401 };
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

function publicSessionRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  const { userKey: _userKey, ...publicRecord } = record;
  return publicRecord;
}

function stripPrivateSessionKey(result) {
  if (!result || typeof result !== "object") return result;
  if (result.session) result.session = publicSessionRecord(result.session);
  if (result.record) result.record = publicSessionRecord(result.record);
  return result;
}

export async function handleBrowserSessionRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/browser-sessions")) return null;
  if (!env.SESSION_STORE) return json({ ok: false, error: "session_store_unavailable" }, 503);

  // Top-level GET lets the user complete Access login before the site sends a credentialed CORS POST.
  if (request.method === "GET" && url.pathname === "/v1/browser-sessions") {
    const authenticated = await browserUserIdentity(request, env);
    if (authenticated.error) return json({ ok: false, error: authenticated.error }, authenticated.status);
    return json({ ok: true, authenticated: true });
  }

  // A distinct audience and immutable Runner identity release the Tunnel credential
  // only to the canonical manually-dispatched desktop workflow.
  if (url.pathname === "/v1/browser-sessions/tunnel-token") {
    if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    if (!await tunnelAuthorized(request, env)) {
      return json({ ok: false, error: "unauthorized_tunnel_request" }, 401);
    }
    if (typeof env.DESKTOP_TUNNEL_TOKEN !== "string" || !env.DESKTOP_TUNNEL_TOKEN) {
      return json({ ok: false, error: "tunnel_token_unavailable" }, 503);
    }
    return json({ ok: true, token: env.DESKTOP_TUNNEL_TOKEN });
  }

  // Only the exact, dispatch-only CI/CD workflow may enqueue an orchestrated session.
  // This endpoint does not enable or weaken the separate human Access admission route.
  if (request.method === "POST" && url.pathname === "/v1/browser-sessions/controller-create") {
    const options = controllerOidcOptions(env);
    if (!options || !await controllerAuthorized(request, env)) {
      return json({ ok: false, error: "unauthorized_controller" }, 401);
    }
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateCreateSessionBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode("browser-session-controller:" + options.subject),
    );
    const controllerKey = [...new Uint8Array(digest)]
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
    const created = await storeRequest(env, "/sessions/create", "POST", {
      id: crypto.randomUUID(),
      idempotencyKey: body.idempotencyKey,
      ttlSeconds: body.ttlSeconds,
      clientKey: controllerKey,
      userKey: controllerKey,
    });
    if (!created.ok) {
      const status = sessionCreateFailureStatus(created);
      const response = json({
        ok: false,
        error: created.error || "session_store_error",
        retryAfterSeconds: created.retryAfterSeconds,
      }, status);
      if (status === 429 && Number.isInteger(created.retryAfterSeconds)) {
        response.headers.set("retry-after", String(created.retryAfterSeconds));
      }
      return response;
    }
    return json({
      ok: true,
      session: publicSessionRecord(created.record),
      reused: created.reused,
    }, created.reused ? 200 : 202);
  }

  // Session creation is gated twice and requires an independently verified human Access identity.
  if (request.method === "POST" && url.pathname === "/v1/browser-sessions") {
    if (env.SESSION_CREATE_ENABLED !== "true" || env.SESSION_ADMISSION_ENABLED !== "true") {
      return json({ ok: false, error: "session_creation_disabled" }, 503);
    }
    const authenticated = await browserUserIdentity(request, env);
    if (authenticated.error) return json({ ok: false, error: authenticated.error }, authenticated.status);
    const { identity } = authenticated;
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const invalid = validateCreateSessionBody(body);
    if (invalid) return json({ ok: false, error: invalid }, 400);
    const address = request.headers.get("cf-connecting-ip") || "unknown";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
    const clientKey = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const userDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`cloudflare-access:${identity.subject}`));
    const userKey = [...new Uint8Array(userDigest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const id = crypto.randomUUID();
    const created = await storeRequest(env, "/sessions/create", "POST", {
      id, idempotencyKey: body.idempotencyKey, ttlSeconds: body.ttlSeconds, clientKey, userKey,
    });
    if (!created.ok) {
      const status = sessionCreateFailureStatus(created);
      const response = json({ ok: false, error: created.error || "session_store_error", retryAfterSeconds: created.retryAfterSeconds }, status);
      if (status === 429 && Number.isInteger(created.retryAfterSeconds)) {
        response.headers.set("retry-after", String(created.retryAfterSeconds));
      }
      return response;
    }
    return json({ ok: true, session: publicSessionRecord(created.record), reused: created.reused }, created.reused ? 200 : 202);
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
    const result = stripPrivateSessionKey(await storeRequest(env, "/sessions/claim", "POST", {}));
    return json(result, result.ok ? 200 : 503);
  }

  const match = url.pathname.match(/^\/v1\/browser-sessions\/([0-9a-f-]{36})(?:\/(heartbeat|stop))?$/i);
  if (!match) return json({ ok: false, error: "not_found" }, 404);
  const [, id, action] = match;

  // The unguessable session UUID is the capability for reading/stopping that one session.
  if (request.method === "GET" && !action) {
    const result = stripPrivateSessionKey(await storeRequest(env, `/sessions/${id}`));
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
