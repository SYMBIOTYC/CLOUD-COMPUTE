import { generateWorkerCredential, hashWorkerToken, parseBearerToken } from "../worker-registry/auth.mjs";
import { verifyGitHubActionsOidc } from "./github-oidc.mjs";

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
});
const nowIso = () => new Date().toISOString();
const id = () => crypto.randomUUID();

export function hasWorkerScope(scopesJson, requiredScope) {
  if (typeof requiredScope !== "string" || !requiredScope.trim()) return false;
  try {
    const scopes = JSON.parse(scopesJson);
    return Boolean(scopes && typeof scopes === "object" && !Array.isArray(scopes) && scopes[requiredScope] === true);
  } catch { return false; }
}

export function isRegistrationPayloadTooLarge(rawBody) {
  return new TextEncoder().encode(rawBody).byteLength > 16384;
}

export async function readBoundedRegistrationBody(request, maxBytes = 16384) {
  const reader = request.body?.getReader();
  if (!reader) return { body: "", tooLarge: false };
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("registration payload exceeds byte limit");
        return { body: null, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: new TextDecoder("utf-8", { fatal: true }).decode(bytes), tooLarge: false };
}

export function validateWorkerRegistration(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "invalid_body";
  const limits = { workerId: 128, displayName: 160, runtime: 80, osArch: 80, softwareVersion: 80 };
  for (const [key, maximum] of Object.entries(limits)) {
    if (typeof body[key] !== "string" || !body[key].trim()
        || body[key].length > maximum || (key === "workerId" && (body[key].trim().length < 3 || !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(body[key].trim())))) return "invalid_" + key;
  }
  if (!Number.isInteger(body.maxConcurrency) || body.maxConcurrency < 1 || body.maxConcurrency > 256) return "invalid_maxConcurrency";
  if (body.capabilities !== undefined && (!Array.isArray(body.capabilities) || body.capabilities.length > 128
      || body.capabilities.some(value => typeof value !== "string" || !value.trim() || value.length > 128)
      || new Set(body.capabilities.map(value => value.trim())).size !== body.capabilities.length)) return "invalid_capabilities";
  if (body.labels !== undefined) {
    if (!body.labels || typeof body.labels !== "object" || Array.isArray(body.labels)) return "invalid_labels";
    const entries = Object.entries(body.labels);
    if (entries.length > 32 || entries.some(([key, value]) => !key.trim() || key.length > 64
        || !["string", "number", "boolean"].includes(typeof value)
        || (typeof value === "string" && value.length > 128)
        || (typeof value === "number" && !Number.isFinite(value)))) return "invalid_labels";
    if (JSON.stringify(body.labels).length > 4096) return "invalid_labels";
  }
  return null;
}

async function adminAuthorized(request, env) {
  const header = request.headers.get("authorization") || "";
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (!token) return false;
  return verifyGitHubActionsOidc(token, {
    audience: env.GITHUB_OIDC_AUDIENCE,
    repository: env.GITHUB_OIDC_REPOSITORY,
    ref: env.GITHUB_OIDC_REF,
    workflowRef: env.GITHUB_OIDC_WORKFLOW_REF,
  });
}

async function workerCredential(request, env) {
  const token = parseBearerToken(request.headers.get("authorization"));
  if (!token) return null;
  const tokenHash = await hashWorkerToken(token);
  const row = await env.STATE_DB.prepare(
    "SELECT c.credential_id,c.token_hash,c.worker_id,c.scopes_json,w.state,w.revoked_at FROM compute_worker_credentials c JOIN compute_workers w ON w.worker_id=c.worker_id WHERE c.token_hash=? AND c.revoked_at IS NULL AND c.expires_at > ? LIMIT 1"
  ).bind(tokenHash, nowIso()).first();
  if (!row || row.token_hash !== tokenHash || !hasWorkerScope(row.scopes_json, "heartbeat")) return null;
  return row;
}

export async function handleWorkerRegistryRequest(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/v1/registry/workers/register" && request.method === "POST") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > 16384) return json({ ok: false, error: "payload_too_large" }, 413);
    let rawBody;
    try {
      const bounded = await readBoundedRegistrationBody(request);
      if (bounded.tooLarge) return json({ ok: false, error: "payload_too_large" }, 413);
      rawBody = bounded.body;
    } catch { return json({ ok: false, error: "invalid_body" }, 400); }
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    const validationError = validateWorkerRegistration(body);
    if (validationError) return json({ ok: false, error: validationError }, 400);
    const workerId = body.workerId.trim();
    const existing = await env.STATE_DB.prepare("SELECT worker_id FROM compute_workers WHERE worker_id=? LIMIT 1").bind(workerId).first();
    if (existing) return json({ ok: false, error: "worker_already_exists" }, 409);

    const credential = await generateWorkerCredential();
    const timestamp = nowIso();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const statements = [
      env.STATE_DB.prepare("INSERT INTO compute_workers(worker_id,display_name,runtime,os_arch,software_version,max_concurrency,state,labels_json,created_at,updated_at) VALUES(?,?,?,?,?,?,'registered',?,?,?)")
        .bind(workerId, body.displayName.trim(), body.runtime.trim(), body.osArch.trim(), body.softwareVersion.trim(), body.maxConcurrency, JSON.stringify(body.labels || {}), timestamp, timestamp),
      ...(body.capabilities || []).map(capability => env.STATE_DB.prepare("INSERT INTO compute_worker_capabilities(worker_id,capability,created_at) VALUES(?,?,?)").bind(workerId, capability.trim(), timestamp)),
      env.STATE_DB.prepare("INSERT INTO compute_worker_credentials(credential_id,worker_id,token_hash,scopes_json,created_at,expires_at) VALUES(?,?,?,?,?,?)")
        .bind(id(), workerId, credential.tokenHash, JSON.stringify({ heartbeat: true }), timestamp, expiresAt),
      env.STATE_DB.prepare("INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) VALUES(?,?,?,?,?)")
        .bind(id(), workerId, "worker_registered", JSON.stringify({ source: "github_actions_oidc" }), timestamp),
    ];
    await env.STATE_DB.batch(statements);
    return json({ ok: true, workerId, credential: credential.token, credentialExpiresAt: expiresAt, state: "registered" }, 201);
  }

  if (url.pathname === "/v1/registry/heartbeat" && request.method === "POST") {
    const credential = await workerCredential(request, env);
    if (!credential || credential.state === "revoked" || credential.revoked_at) return json({ ok: false, error: "unauthorized" }, 401);
    const timestamp = nowIso();
    const results = await env.STATE_DB.batch([
      env.STATE_DB.prepare(
        "UPDATE compute_workers SET state=CASE WHEN state='draining' THEN state ELSE 'ready' END,last_heartbeat_at=?,updated_at=? WHERE worker_id=? AND revoked_at IS NULL AND state<>'revoked' AND EXISTS (SELECT 1 FROM compute_worker_credentials WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>?)"
      ).bind(timestamp, timestamp, credential.worker_id, credential.credential_id, credential.worker_id, timestamp),
      env.STATE_DB.prepare(
        "UPDATE compute_worker_credentials SET last_used_at=? WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>? AND EXISTS (SELECT 1 FROM compute_workers WHERE worker_id=? AND revoked_at IS NULL AND state<>'revoked')"
      ).bind(timestamp, credential.credential_id, credential.worker_id, timestamp, credential.worker_id),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
      ).bind(id(), credential.worker_id, "heartbeat", "{}", timestamp),
    ]);
    if (results?.[0]?.meta?.changes !== 1 || results?.[1]?.meta?.changes !== 1) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }
    return json({ ok: true, workerId: credential.worker_id, heartbeatAt: timestamp });
  }

  const rotationMatch = new RegExp("^/v1/registry/workers/([^/]+)/credentials/rotate$").exec(url.pathname);
  if (rotationMatch && request.method === "POST") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    let workerId;
    try { workerId = decodeURIComponent(rotationMatch[1]); } catch {
      return json({ ok: false, error: "invalid_worker_id" }, 400);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(workerId)) {
      return json({ ok: false, error: "invalid_worker_id" }, 400);
    }
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_body" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)
        || typeof body.expectedCredentialId !== "string"
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(body.expectedCredentialId)) {
      return json({ ok: false, error: "invalid_expected_credential_id" }, 400);
    }

    const active = await env.STATE_DB.prepare(
      "SELECT c.credential_id,c.scopes_json,w.state,w.revoked_at FROM compute_worker_credentials c JOIN compute_workers w ON w.worker_id=c.worker_id WHERE c.worker_id=? AND c.revoked_at IS NULL AND c.expires_at>? LIMIT 1"
    ).bind(workerId, nowIso()).first();
    if (!active) {
      const worker = await env.STATE_DB.prepare(
        "SELECT worker_id,state,revoked_at FROM compute_workers WHERE worker_id=? LIMIT 1"
      ).bind(workerId).first();
      return worker
        ? json({ ok: false, error: worker.state === "revoked" || worker.revoked_at ? "worker_revoked" : "active_credential_not_found" }, 409)
        : json({ ok: false, error: "worker_not_found" }, 404);
    }
    if (active.state === "revoked" || active.revoked_at) {
      return json({ ok: false, error: "worker_revoked" }, 409);
    }
    if (active.credential_id !== body.expectedCredentialId) {
      return json({ ok: false, error: "credential_rotation_conflict" }, 409);
    }

    const credential = await generateWorkerCredential();
    const timestamp = nowIso();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const nextCredentialId = id();
    const results = await env.STATE_DB.batch([
      env.STATE_DB.prepare(
        "UPDATE compute_worker_credentials SET revoked_at=?,rotated_at=? WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>? AND EXISTS (SELECT 1 FROM compute_workers WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL)"
      ).bind(timestamp, timestamp, body.expectedCredentialId, workerId, timestamp, workerId),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_credentials(credential_id,worker_id,token_hash,scopes_json,created_at,expires_at) SELECT ?,?,?,?,?,? WHERE changes()>0 AND EXISTS (SELECT 1 FROM compute_workers WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL)"
      ).bind(nextCredentialId, workerId, credential.tokenHash, active.scopes_json, timestamp, expiresAt, workerId),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
      ).bind(id(), workerId, "worker_credential_rotated", JSON.stringify({ source: "github_actions_oidc", previousCredentialId: body.expectedCredentialId, credentialId: nextCredentialId }), timestamp),
    ]);
    if (results?.[0]?.meta?.changes !== 1 || results?.[1]?.meta?.changes !== 1) {
      return json({ ok: false, error: "credential_rotation_conflict" }, 409);
    }
    return json({ ok: true, workerId, credential: credential.token, credentialExpiresAt: expiresAt });
  }

  const lifecycleMatch = new RegExp("^/v1/registry/workers/([^/]+)/(drain|revoke)$").exec(url.pathname);
  if (lifecycleMatch && request.method === "POST") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    let workerId;
    try { workerId = decodeURIComponent(lifecycleMatch[1]); } catch {
      return json({ ok: false, error: "invalid_worker_id" }, 400);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(workerId)) {
      return json({ ok: false, error: "invalid_worker_id" }, 400);
    }

    const operation = lifecycleMatch[2];
    const worker = await env.STATE_DB.prepare(
      "SELECT worker_id,state,revoked_at FROM compute_workers WHERE worker_id=? LIMIT 1"
    ).bind(workerId).first();
    if (!worker) return json({ ok: false, error: "worker_not_found" }, 404);

    if (operation === "drain") {
      if (worker.state === "revoked" || worker.revoked_at) {
        return json({ ok: false, error: "worker_revoked" }, 409);
      }
      if (worker.state === "draining") {
        return json({ ok: true, workerId, state: "draining" });
      }
      const timestamp = nowIso();
      const results = await env.STATE_DB.batch([
        env.STATE_DB.prepare(
          "UPDATE compute_workers SET state='draining',updated_at=? WHERE worker_id=? AND state NOT IN ('draining','revoked') AND revoked_at IS NULL"
        ).bind(timestamp, workerId),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
        ).bind(id(), workerId, "worker_draining", JSON.stringify({ source: "github_actions_oidc", previousState: worker.state }), timestamp),
      ]);
      if (results?.[0]?.meta?.changes === 0) {
        const current = await env.STATE_DB.prepare(
          "SELECT worker_id,state,revoked_at FROM compute_workers WHERE worker_id=? LIMIT 1"
        ).bind(workerId).first();
        if (current?.state === "draining") return json({ ok: true, workerId, state: "draining" });
        return json({ ok: false, error: "worker_revoked" }, 409);
      }
      return json({ ok: true, workerId, state: "draining" });
    }

    if (worker.state === "revoked" && worker.revoked_at) {
      return json({ ok: true, workerId, state: "revoked" });
    }
    const timestamp = nowIso();
    const results = await env.STATE_DB.batch([
      env.STATE_DB.prepare(
        "UPDATE compute_workers SET state='revoked',revoked_at=?,updated_at=? WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL"
      ).bind(timestamp, timestamp, workerId),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
      ).bind(id(), workerId, "worker_revoked", JSON.stringify({ source: "github_actions_oidc", previousState: worker.state }), timestamp),
      env.STATE_DB.prepare(
        "UPDATE compute_worker_credentials SET revoked_at=? WHERE worker_id=? AND revoked_at IS NULL"
      ).bind(timestamp, workerId),
    ]);
    if (results?.[0]?.meta?.changes === 0) {
      const current = await env.STATE_DB.prepare(
        "SELECT worker_id,state,revoked_at FROM compute_workers WHERE worker_id=? LIMIT 1"
      ).bind(workerId).first();
      if (current?.state === "revoked" && current.revoked_at) return json({ ok: true, workerId, state: "revoked" });
      return json({ ok: false, error: "worker_state_conflict" }, 409);
    }
    return json({ ok: true, workerId, state: "revoked" });
  }

  if (url.pathname === "/v1/registry/workers" && request.method === "GET") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    const result = await env.STATE_DB.prepare(
      "SELECT worker_id,display_name,runtime,os_arch,software_version,max_concurrency,state,last_heartbeat_at,created_at,updated_at FROM compute_workers ORDER BY created_at DESC"
    ).all();
    return json({ ok: true, workers: result.results || [] });
  }

  return null;
}
