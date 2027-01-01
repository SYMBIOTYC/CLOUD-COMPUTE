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


const hasExactKeys = (body, keys) => Object.keys(body).length === keys.length
  && keys.every(key => Object.prototype.hasOwnProperty.call(body, key));

export function validateWorkerHeartbeat(body, expectedWorkerId) {
  if (!body || typeof body !== "object" || Array.isArray(body)
      || !hasExactKeys(body, ["hostId", "bootId", "sequence", "agentVersion", "health"])) {
    return "invalid_body";
  }
  if (typeof body.hostId !== "string" || body.hostId !== expectedWorkerId) {
    return "host_identity_mismatch";
  }
  if (typeof body.bootId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.bootId)) {
    return "invalid_boot_id";
  }
  if (!Number.isSafeInteger(body.sequence) || body.sequence < 1) return "invalid_sequence";
  if (typeof body.agentVersion !== "string" || body.agentVersion.length > 80
      || !/^\d+\.\d+\.\d+$/.test(body.agentVersion)) return "invalid_agent_version";
  const health = body.health;
  if (!health || typeof health !== "object" || Array.isArray(health)
      || !hasExactKeys(health, ["state", "load1m", "memoryTotalBytes", "memoryAvailableBytes", "uptimeSeconds"])
      || !["healthy", "degraded"].includes(health.state)
      || typeof health.load1m !== "number" || !Number.isFinite(health.load1m)
      || health.load1m < 0 || health.load1m > 256
      || !Number.isSafeInteger(health.memoryTotalBytes) || health.memoryTotalBytes < 1
      || !Number.isSafeInteger(health.memoryAvailableBytes) || health.memoryAvailableBytes < 0
      || health.memoryAvailableBytes > health.memoryTotalBytes
      || !Number.isSafeInteger(health.uptimeSeconds) || health.uptimeSeconds < 0) {
    return "invalid_health";
  }
  return null;
}

export function validateLeaseCreateBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)
      || !hasExactKeys(body, ["workerId", "jobId", "ttlSeconds"])) return "invalid_body";
  if (typeof body.workerId !== "string" || body.workerId.length < 3 || body.workerId.length > 128
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(body.workerId)) return "invalid_worker_id";
  if (typeof body.jobId !== "string" || body.jobId.length < 1 || body.jobId.length > 128
      || body.jobId.trim() !== body.jobId || /[\u0000-\u001f\u007f]/.test(body.jobId)) return "invalid_job_id";
  if (!Number.isInteger(body.ttlSeconds) || body.ttlSeconds < 30 || body.ttlSeconds > 3600) return "invalid_ttl";
  return null;
}

export function validateLeaseRenewBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)
      || !hasExactKeys(body, ["generation", "ttlSeconds"])) return "invalid_body";
  if (!Number.isSafeInteger(body.generation) || body.generation < 1) return "invalid_generation";
  if (!Number.isInteger(body.ttlSeconds) || body.ttlSeconds < 30 || body.ttlSeconds > 3600) return "invalid_ttl";
  return null;
}

export function validateLeaseReleaseBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)
      || !hasExactKeys(body, ["generation"])) return "invalid_body";
  if (!Number.isSafeInteger(body.generation) || body.generation < 1) return "invalid_generation";
  return null;
}

async function readLeaseJsonBody(request) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > 4096) return { error: "payload_too_large", status: 413 };
  let rawBody;
  try {
    const bounded = await readBoundedRegistrationBody(request, 4096);
    if (bounded.tooLarge) return { error: "payload_too_large", status: 413 };
    rawBody = bounded.body;
  } catch {
    return { error: "invalid_body", status: 400 };
  }
  try {
    return { body: JSON.parse(rawBody) };
  } catch {
    return { error: "invalid_json", status: 400 };
  }
}

function leaseResponse(row) {
  return {
    leaseId: row.lease_id,
    workerId: row.worker_id,
    jobId: row.job_id,
    status: row.status,
    generation: row.generation,
    issuedAt: row.issued_at,
    renewedAt: row.renewed_at,
    expiresAt: row.expires_at,
    releasedAt: row.released_at,
    expiredAt: row.expired_at,
    revokedAt: row.revoked_at,
  };
}

async function findLease(env, leaseId) {
  return env.STATE_DB.prepare(
    "SELECT lease_id,worker_id,job_id,status,generation,issued_at,renewed_at,expires_at,released_at,expired_at,revoked_at FROM compute_worker_leases WHERE lease_id=? LIMIT 1"
  ).bind(leaseId).first();
}

async function expireLease(env, lease, timestamp) {
  const transitionId = id();
  const results = await env.STATE_DB.batch([
    env.STATE_DB.prepare(
      "UPDATE compute_worker_leases SET status='expired',expired_at=?,expired_transition_id=? WHERE lease_id=? AND generation=? AND status='active' AND expires_at<=?"
    ).bind(timestamp, transitionId, lease.lease_id, lease.generation, timestamp),
    env.STATE_DB.prepare(
      "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT lower(hex(randomblob(16))),worker_id,'lease_expired',json_object('leaseId',lease_id,'generation',generation,'transitionId',?),? FROM compute_worker_leases WHERE expired_transition_id=?"
    ).bind(transitionId, timestamp, transitionId),
  ]);
  return results?.[0]?.meta?.changes === 1;
}

async function leaseConflictAfterCreate(env, workerId, jobId) {
  const worker = await env.STATE_DB.prepare(
    "SELECT worker_id,state,max_concurrency,revoked_at,host_lease_expires_at FROM compute_workers WHERE worker_id=? LIMIT 1"
  ).bind(workerId).first();
  if (!worker) return "worker_not_found";
  if (worker.state !== "ready" || worker.revoked_at) return "worker_not_eligible";
  if (!worker.host_lease_expires_at || Date.parse(worker.host_lease_expires_at) <= Date.now()) {
    return "worker_heartbeat_expired";
  }
  const activeJob = await env.STATE_DB.prepare(
    "SELECT lease_id FROM compute_worker_leases WHERE job_id=? AND status='active' LIMIT 1"
  ).bind(jobId).first();
  if (activeJob) return "job_already_leased";
  const count = await env.STATE_DB.prepare(
    "SELECT COUNT(*) AS active_count FROM compute_worker_leases WHERE worker_id=? AND status='active' AND expires_at>?"
  ).bind(workerId, nowIso()).first();
  if ((count?.active_count || 0) >= worker.max_concurrency) return "worker_at_capacity";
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
    subject: env.GITHUB_OIDC_SUBJECT,
  });
}

async function workerCredential(request, env) {
  const token = parseBearerToken(request.headers.get("authorization"));
  if (!token) return null;
  const tokenHash = await hashWorkerToken(token);
  const timestamp = nowIso();
  const row = await env.STATE_DB.prepare(
    "SELECT c.credential_id,c.token_hash,c.worker_id,c.scopes_json,w.state,w.revoked_at,0 AS pending FROM compute_worker_credentials c JOIN compute_workers w ON w.worker_id=c.worker_id WHERE c.token_hash=? AND c.revoked_at IS NULL AND c.expires_at > ? LIMIT 1"
  ).bind(tokenHash, timestamp).first();
  if (row && row.token_hash === tokenHash && hasWorkerScope(row.scopes_json, "heartbeat")) return row;
  const pending = await env.STATE_DB.prepare(
    "SELECT w.pending_credential_id AS credential_id,w.pending_token_hash AS token_hash,w.worker_id,'{\"heartbeat\":true}' AS scopes_json,w.state,w.revoked_at,1 AS pending FROM compute_workers w WHERE w.pending_token_hash=? AND w.pending_expires_at>? AND w.state<>'revoked' AND w.revoked_at IS NULL LIMIT 1"
  ).bind(tokenHash, timestamp).first();
  if (!pending || pending.token_hash !== tokenHash) return null;
  return pending;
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
    const parsed = await readLeaseJsonBody(request);
    if (parsed.error) return json({ ok: false, error: parsed.error }, parsed.status);
    const validationError = validateWorkerHeartbeat(parsed.body, credential.worker_id);
    if (validationError) {
      return json({ ok: false, error: validationError }, validationError === "host_identity_mismatch" ? 403 : 400);
    }

    const timestamp = nowIso();
    const hostLeaseExpiresAt = new Date(Date.parse(timestamp) + 120_000).toISOString();
    const healthJson = JSON.stringify(parsed.body.health);
    let results;
    if (credential.pending) {
      results = await env.STATE_DB.batch([
        env.STATE_DB.prepare(
          "UPDATE compute_worker_credentials SET revoked_at=?,rotated_at=? WHERE worker_id=? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM compute_workers WHERE worker_id=? AND pending_credential_id=? AND pending_token_hash=? AND pending_expires_at>? AND heartbeat_sequence<? AND state<>'revoked' AND revoked_at IS NULL)"
        ).bind(timestamp, timestamp, credential.worker_id, credential.worker_id, credential.credential_id,
          credential.token_hash, timestamp, parsed.body.sequence),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_credentials(credential_id,worker_id,token_hash,scopes_json,created_at,expires_at) SELECT pending_credential_id,worker_id,pending_token_hash,'{\"heartbeat\":true}',?,pending_expires_at FROM compute_workers WHERE worker_id=? AND pending_credential_id=? AND pending_token_hash=? AND pending_expires_at>? AND changes()>0"
        ).bind(timestamp, credential.worker_id, credential.credential_id, credential.token_hash, timestamp),
        env.STATE_DB.prepare(
          "UPDATE compute_workers SET state=CASE WHEN state='draining' THEN state ELSE 'ready' END,last_heartbeat_at=?,updated_at=?,host_boot_id=?,heartbeat_sequence=?,agent_version=?,health_json=?,host_lease_expires_at=?,pending_credential_id=NULL,pending_token_hash=NULL,pending_expires_at=NULL WHERE worker_id=? AND heartbeat_sequence<? AND pending_credential_id=? AND pending_token_hash=? AND EXISTS (SELECT 1 FROM compute_worker_credentials WHERE credential_id=? AND worker_id=? AND token_hash=? AND revoked_at IS NULL) AND changes()>0"
        ).bind(timestamp, timestamp, parsed.body.bootId, parsed.body.sequence, parsed.body.agentVersion, healthJson, hostLeaseExpiresAt,
          credential.worker_id, parsed.body.sequence, credential.credential_id, credential.token_hash,
          credential.credential_id, credential.worker_id, credential.token_hash),
        env.STATE_DB.prepare(
          "UPDATE compute_worker_credentials SET last_used_at=? WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>? AND EXISTS (SELECT 1 FROM compute_workers WHERE worker_id=? AND heartbeat_sequence=? AND host_boot_id=? AND pending_credential_id IS NULL)"
        ).bind(timestamp, credential.credential_id, credential.worker_id, timestamp, credential.worker_id,
          parsed.body.sequence, parsed.body.bootId),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
        ).bind(id(), credential.worker_id, "worker_credential_rotated", JSON.stringify({
          source: "host_self_service",
          credentialId: credential.credential_id,
        }), timestamp),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? FROM compute_workers WHERE worker_id=? AND heartbeat_sequence=? AND host_boot_id=? AND pending_credential_id IS NULL"
        ).bind(id(), credential.worker_id, "heartbeat", JSON.stringify({
          bootId: parsed.body.bootId,
          sequence: parsed.body.sequence,
          agentVersion: parsed.body.agentVersion,
          healthState: parsed.body.health.state,
          hostLeaseExpiresAt,
        }), timestamp, credential.worker_id, parsed.body.sequence, parsed.body.bootId),
      ]);
      if (results?.[0]?.meta?.changes !== 1 || results?.[1]?.meta?.changes !== 1 ||
          results?.[2]?.meta?.changes !== 1 || results?.[3]?.meta?.changes !== 1) {
        const current = await env.STATE_DB.prepare(
          "SELECT state,revoked_at,heartbeat_sequence FROM compute_workers WHERE worker_id=? LIMIT 1"
        ).bind(credential.worker_id).first();
        if (!current || current.revoked_at || current.state === "revoked") {
          return json({ ok: false, error: "unauthorized" }, 401);
        }
        if (Number(current.heartbeat_sequence || 0) >= parsed.body.sequence) {
          return json({ ok: false, error: "heartbeat_sequence_conflict" }, 409);
        }
        return json({ ok: false, error: "credential_rotation_conflict" }, 409);
      }
    } else {
      results = await env.STATE_DB.batch([
        env.STATE_DB.prepare(
          "UPDATE compute_workers SET state=CASE WHEN state='draining' THEN state ELSE 'ready' END,last_heartbeat_at=?,updated_at=?,host_boot_id=?,heartbeat_sequence=?,agent_version=?,health_json=?,host_lease_expires_at=? WHERE worker_id=? AND revoked_at IS NULL AND state<>'revoked' AND heartbeat_sequence<? AND EXISTS (SELECT 1 FROM compute_worker_credentials WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>?)"
        ).bind(timestamp, timestamp, parsed.body.bootId, parsed.body.sequence, parsed.body.agentVersion, healthJson, hostLeaseExpiresAt,
          credential.worker_id, parsed.body.sequence, credential.credential_id, credential.worker_id, timestamp),
        env.STATE_DB.prepare(
          "UPDATE compute_worker_credentials SET last_used_at=? WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>? AND EXISTS (SELECT 1 FROM compute_workers WHERE worker_id=? AND revoked_at IS NULL AND state<>'revoked' AND heartbeat_sequence=? AND host_boot_id=?)"
        ).bind(timestamp, credential.credential_id, credential.worker_id, timestamp, credential.worker_id,
          parsed.body.sequence, parsed.body.bootId),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
        ).bind(id(), credential.worker_id, "heartbeat", JSON.stringify({
          bootId: parsed.body.bootId,
          sequence: parsed.body.sequence,
          agentVersion: parsed.body.agentVersion,
          healthState: parsed.body.health.state,
          hostLeaseExpiresAt,
        }), timestamp),
      ]);
      if (results?.[0]?.meta?.changes !== 1 || results?.[1]?.meta?.changes !== 1) {
        const current = await env.STATE_DB.prepare(
          "SELECT state,revoked_at,heartbeat_sequence FROM compute_workers WHERE worker_id=? LIMIT 1"
        ).bind(credential.worker_id).first();
        if (!current || current.revoked_at || current.state === "revoked") {
          return json({ ok: false, error: "unauthorized" }, 401);
        }
        if (Number(current.heartbeat_sequence || 0) >= parsed.body.sequence) {
          return json({ ok: false, error: "heartbeat_sequence_conflict" }, 409);
        }
        return json({ ok: false, error: "unauthorized" }, 401);
      }
    }

    return json({
      ok: true,
      workerId: credential.worker_id,
      heartbeatAt: timestamp,
      heartbeatSequence: parsed.body.sequence,
      hostLeaseExpiresAt,
      credentialRotated: Boolean(credential.pending),
    });
  }


  const credentialRotateMatch = new RegExp("^/v1/registry/workers/([^/]+)/credentials/rotate$").exec(url.pathname);
  if (credentialRotateMatch && request.method === "POST") {
    const credential = await workerCredential(request, env);
    if (!credential || credential.pending || credential.state === "revoked" || credential.revoked_at) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }
    let workerId;
    try { workerId = decodeURIComponent(credentialRotateMatch[1]); }
    catch { return json({ ok: false, error: "invalid_worker_id" }, 400); }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(workerId)) {
      return json({ ok: false, error: "invalid_worker_id" }, 400);
    }
    if (workerId !== credential.worker_id) return json({ ok: false, error: "worker_identity_mismatch" }, 403);

    const nextCredential = await generateWorkerCredential();
    const timestamp = nowIso();
    const nextCredentialId = id();
    const expiresAt = new Date(Date.parse(timestamp) + 30 * 24 * 60 * 60 * 1000).toISOString();
    const results = await env.STATE_DB.batch([
      env.STATE_DB.prepare(
        "UPDATE compute_workers SET pending_credential_id=?,pending_token_hash=?,pending_expires_at=? WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM compute_worker_credentials WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>?)"
      ).bind(nextCredentialId, nextCredential.tokenHash, expiresAt, workerId, credential.credential_id, workerId, timestamp),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
      ).bind(id(), workerId, "worker_credential_rotation_pending", JSON.stringify({
        source: "host_self_service",
        previousCredentialId: credential.credential_id,
        pendingCredentialId: nextCredentialId,
        expiresAt,
      }), timestamp),
    ]);
    if (results?.[0]?.meta?.changes !== 1) {
      return json({ ok: false, error: "credential_rotation_conflict" }, 409);
    }
    return json({
      ok: true,
      workerId,
      credentialId: nextCredentialId,
      credential: nextCredential.token,
      credentialExpiresAt: expiresAt,
      activation: "next_successful_heartbeat",
    });
  }

  const leaseCollection = "/v1/registry/leases";
  if (url.pathname === leaseCollection && request.method === "POST") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    const parsed = await readLeaseJsonBody(request);
    if (parsed.error) return json({ ok: false, error: parsed.error }, parsed.status);
    const validationError = validateLeaseCreateBody(parsed.body);
    if (validationError) return json({ ok: false, error: validationError }, 400);

    const { workerId, jobId, ttlSeconds } = parsed.body;
    const worker = await env.STATE_DB.prepare(
      "SELECT worker_id,state,max_concurrency,revoked_at,host_lease_expires_at FROM compute_workers WHERE worker_id=? LIMIT 1"
    ).bind(workerId).first();
    if (!worker) return json({ ok: false, error: "worker_not_found" }, 404);
    if (worker.state !== "ready" || worker.revoked_at) {
      return json({ ok: false, error: "worker_not_eligible" }, 409);
    }

    const timestamp = nowIso();
    const expiresAt = new Date(Date.parse(timestamp) + ttlSeconds * 1000).toISOString();
    const leaseId = "lease-" + id();
    const expiredTransitionId = id();
    let results;
    try {
      results = await env.STATE_DB.batch([
        env.STATE_DB.prepare(
          "UPDATE compute_worker_leases SET status='expired',expired_at=?,expired_transition_id=? WHERE status='active' AND expires_at<=? AND (job_id=? OR worker_id=?)"
        ).bind(timestamp, expiredTransitionId, timestamp, jobId, workerId),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT lower(hex(randomblob(16))),worker_id,'lease_expired',json_object('leaseId',lease_id,'generation',generation,'transitionId',?),? FROM compute_worker_leases WHERE expired_transition_id=?"
        ).bind(expiredTransitionId, timestamp, expiredTransitionId),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_leases(lease_id,worker_id,job_id,status,generation,issued_at,expires_at) SELECT ?,w.worker_id,?,'active',COALESCE((SELECT MAX(generation)+1 FROM compute_worker_leases WHERE job_id=?),1),?,? FROM compute_workers w WHERE w.worker_id=? AND w.state='ready' AND w.revoked_at IS NULL AND w.host_lease_expires_at>? AND (SELECT COUNT(*) FROM compute_worker_leases l WHERE l.worker_id=w.worker_id AND l.status='active' AND l.expires_at>?)<w.max_concurrency AND NOT EXISTS(SELECT 1 FROM compute_worker_leases l WHERE l.job_id=? AND l.status='active')"
        ).bind(leaseId, jobId, jobId, timestamp, expiresAt, workerId, timestamp, timestamp, jobId),
        env.STATE_DB.prepare(
          "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,worker_id,'lease_created',json_object('leaseId',lease_id,'jobId',job_id,'generation',generation),? FROM compute_worker_leases WHERE lease_id=? AND changes()>0"
        ).bind(id(), timestamp, leaseId),
      ]);
    } catch (error) {
      const conflict = await leaseConflictAfterCreate(env, workerId, jobId);
      if (conflict) return json({ ok: false, error: conflict }, conflict === "worker_not_found" ? 404 : 409);
      throw error;
    }
    if (results?.[2]?.meta?.changes !== 1) {
      const conflict = await leaseConflictAfterCreate(env, workerId, jobId);
      return json({ ok: false, error: conflict || "worker_not_eligible" }, conflict === "worker_not_found" ? 404 : 409);
    }
    const created = await findLease(env, leaseId);
    return json({ ok: true, lease: leaseResponse(created) }, 201);
  }

  const renewMatch = new RegExp("^/v1/registry/leases/([^/]+)/renew$").exec(url.pathname);
  if (renewMatch && request.method === "POST") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    let leaseId;
    try { leaseId = decodeURIComponent(renewMatch[1]); } catch {
      return json({ ok: false, error: "invalid_lease_id" }, 400);
    }
    if (leaseId.length < 3 || leaseId.length > 128) return json({ ok: false, error: "invalid_lease_id" }, 400);
    const parsed = await readLeaseJsonBody(request);
    if (parsed.error) return json({ ok: false, error: parsed.error }, parsed.status);
    const validationError = validateLeaseRenewBody(parsed.body);
    if (validationError) return json({ ok: false, error: validationError }, 400);
    const lease = await findLease(env, leaseId);
    if (!lease) return json({ ok: false, error: "lease_not_found" }, 404);
    if (lease.generation !== parsed.body.generation) return json({ ok: false, error: "lease_generation_conflict" }, 409);
    if (lease.status !== "active") return json({ ok: false, error: "lease_not_active" }, 409);

    const timestamp = nowIso();
    if (lease.expires_at <= timestamp) {
      await expireLease(env, lease, timestamp);
      return json({ ok: false, error: "lease_expired" }, 409);
    }
    const expiresAt = new Date(Date.parse(timestamp) + parsed.body.ttlSeconds * 1000).toISOString();
    const results = await env.STATE_DB.batch([
      env.STATE_DB.prepare(
        "UPDATE compute_worker_leases SET renewed_at=?,expires_at=? WHERE lease_id=? AND generation=? AND status='active' AND expires_at>? AND EXISTS(SELECT 1 FROM compute_workers WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL)"
      ).bind(timestamp, expiresAt, leaseId, parsed.body.generation, timestamp, lease.worker_id),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
      ).bind(id(), lease.worker_id, "lease_renewed", JSON.stringify({ leaseId, generation: lease.generation, expiresAt }), timestamp),
    ]);
    if (results?.[0]?.meta?.changes !== 1) {
      const current = await findLease(env, leaseId);
      if (current?.status === "active" && current.expires_at <= timestamp) return json({ ok: false, error: "lease_expired" }, 409);
      if (current?.status === "revoked") return json({ ok: false, error: "worker_revoked" }, 409);
      if (current && current.generation !== parsed.body.generation) return json({ ok: false, error: "lease_generation_conflict" }, 409);
      return json({ ok: false, error: "lease_not_active" }, 409);
    }
    return json({ ok: true, lease: leaseResponse(await findLease(env, leaseId)) });
  }

  const releaseMatch = new RegExp("^/v1/registry/leases/([^/]+)/release$").exec(url.pathname);
  if (releaseMatch && request.method === "POST") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    let leaseId;
    try { leaseId = decodeURIComponent(releaseMatch[1]); } catch {
      return json({ ok: false, error: "invalid_lease_id" }, 400);
    }
    if (leaseId.length < 3 || leaseId.length > 128) return json({ ok: false, error: "invalid_lease_id" }, 400);
    const parsed = await readLeaseJsonBody(request);
    if (parsed.error) return json({ ok: false, error: parsed.error }, parsed.status);
    const validationError = validateLeaseReleaseBody(parsed.body);
    if (validationError) return json({ ok: false, error: validationError }, 400);
    const lease = await findLease(env, leaseId);
    if (!lease) return json({ ok: false, error: "lease_not_found" }, 404);
    if (lease.generation !== parsed.body.generation) return json({ ok: false, error: "lease_generation_conflict" }, 409);
    if (lease.status === "released") return json({ ok: true, lease: leaseResponse(lease) });
    if (lease.status === "expired") return json({ ok: false, error: "lease_expired" }, 409);
    if (lease.status !== "active") return json({ ok: false, error: "lease_not_active" }, 409);

    const timestamp = nowIso();
    if (lease.expires_at <= timestamp) {
      await expireLease(env, lease, timestamp);
      return json({ ok: false, error: "lease_expired" }, 409);
    }
    const results = await env.STATE_DB.batch([
      env.STATE_DB.prepare(
        "UPDATE compute_worker_leases SET status='released',released_at=? WHERE lease_id=? AND generation=? AND status='active' AND expires_at>? AND EXISTS(SELECT 1 FROM compute_workers WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL)"
      ).bind(timestamp, leaseId, parsed.body.generation, timestamp, lease.worker_id),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
      ).bind(id(), lease.worker_id, "lease_released", JSON.stringify({ leaseId, generation: lease.generation }), timestamp),
    ]);
    if (results?.[0]?.meta?.changes !== 1) {
      const current = await findLease(env, leaseId);
      if (current?.status === "released" && current.generation === parsed.body.generation) {
        return json({ ok: true, lease: leaseResponse(current) });
      }
      if (current?.status === "active" && current.expires_at <= timestamp) return json({ ok: false, error: "lease_expired" }, 409);
      if (current?.status === "revoked") return json({ ok: false, error: "worker_revoked" }, 409);
      if (current && current.generation !== parsed.body.generation) return json({ ok: false, error: "lease_generation_conflict" }, 409);
      return json({ ok: false, error: "lease_not_active" }, 409);
    }
    return json({ ok: true, lease: leaseResponse(await findLease(env, leaseId)) });
  }

  const readLeaseMatch = new RegExp("^/v1/registry/leases/([^/]+)$").exec(url.pathname);
  if (readLeaseMatch && request.method === "GET") {
    if (!await adminAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);
    let leaseId;
    try { leaseId = decodeURIComponent(readLeaseMatch[1]); } catch {
      return json({ ok: false, error: "invalid_lease_id" }, 400);
    }
    if (leaseId.length < 3 || leaseId.length > 128) return json({ ok: false, error: "invalid_lease_id" }, 400);
    const lease = await findLease(env, leaseId);
    if (!lease) return json({ ok: false, error: "lease_not_found" }, 404);
    return json({ ok: true, lease: leaseResponse(lease) });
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

    const timestamp = nowIso();
    const workerRevokedAt = worker.revoked_at || timestamp;
    const expiredTransitionId = id();
    const revokedTransitionId = id();
    const results = await env.STATE_DB.batch([
      env.STATE_DB.prepare(
        "UPDATE compute_workers SET state='revoked',revoked_at=?,updated_at=? WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL"
      ).bind(workerRevokedAt, timestamp, workerId),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT ?,?,?,?,? WHERE changes()>0"
      ).bind(id(), workerId, "worker_revoked", JSON.stringify({ source: "github_actions_oidc", previousState: worker.state }), timestamp),
      env.STATE_DB.prepare(
        "UPDATE compute_worker_credentials SET revoked_at=? WHERE worker_id=? AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM compute_workers WHERE worker_id=? AND state='revoked' AND revoked_at=?)"
      ).bind(workerRevokedAt, workerId, workerId, workerRevokedAt),
      env.STATE_DB.prepare(
        "UPDATE compute_worker_leases SET status='expired',expired_at=?,expired_transition_id=? WHERE worker_id=? AND status='active' AND expires_at<=? AND EXISTS(SELECT 1 FROM compute_workers WHERE worker_id=? AND state='revoked' AND revoked_at=?)"
      ).bind(timestamp, expiredTransitionId, workerId, timestamp, workerId, workerRevokedAt),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT lower(hex(randomblob(16))),worker_id,'lease_expired',json_object('leaseId',lease_id,'generation',generation,'transitionId',?),? FROM compute_worker_leases WHERE expired_transition_id=?"
      ).bind(expiredTransitionId, timestamp, expiredTransitionId),
      env.STATE_DB.prepare(
        "UPDATE compute_worker_leases SET status='revoked',revoked_at=?,revoked_transition_id=? WHERE worker_id=? AND status='active' AND expires_at>? AND EXISTS(SELECT 1 FROM compute_workers WHERE worker_id=? AND state='revoked' AND revoked_at=?)"
      ).bind(timestamp, revokedTransitionId, workerId, timestamp, workerId, workerRevokedAt),
      env.STATE_DB.prepare(
        "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) SELECT lower(hex(randomblob(16))),worker_id,'lease_revoked',json_object('leaseId',lease_id,'generation',generation,'transitionId',?),? FROM compute_worker_leases WHERE revoked_transition_id=?"
      ).bind(revokedTransitionId, timestamp, revokedTransitionId),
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
      "SELECT worker_id,display_name,runtime,os_arch,software_version,max_concurrency,state,last_heartbeat_at,created_at,updated_at,host_boot_id,heartbeat_sequence,agent_version,health_json,host_lease_expires_at FROM compute_workers ORDER BY created_at DESC"
    ).all();
    const now = Date.now();
    const workers = (result.results || []).map(worker => {
      const expiresAt = typeof worker.host_lease_expires_at === "string"
        ? Date.parse(worker.host_lease_expires_at)
        : NaN;
      const hostPresence = !Number.isFinite(expiresAt)
        ? "NOT_SEEN"
        : expiresAt <= now ? "EXPIRED" : "ACTIVE";
      const health = (() => {
        try {
          const value = JSON.parse(worker.health_json || "{}");
          return value && typeof value === "object" && !Array.isArray(value) ? value : {};
        } catch {
          return {};
        }
      })();
      const { health_json: _healthJson, ...safeWorker } = worker;
      return {
        ...safeWorker,
        health,
        hostPresence,
        hostLeaseRemainingSeconds: hostPresence === "ACTIVE"
          ? Math.max(0, Math.floor((expiresAt - now) / 1000))
          : 0,
      };
    });
    return json({ ok: true, workers });
  }

  return null;
}
