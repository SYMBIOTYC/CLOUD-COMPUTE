import { handleWorkerRegistryRequest } from "./worker-registry-api.mjs";

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  },
});

const parseJson = (value, fallback = {}) => {
  try { return JSON.parse(value); } catch { return fallback; }
};

function parseUtc(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  return Date.parse(normalized);
}

function finiteNonNegative(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function authorized(request, env) {
  const expected = env.API_TOKEN;
  const header = request.headers.get('authorization') || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (typeof expected !== 'string' || expected.length < 32 || supplied.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return mismatch === 0;
}

/**
 * Converts independent provider quota rows into a freshness-aware view.
 * It deliberately does not aggregate across accounts or metric types.
 */
export function summarizeQuotaRows(rows, nowMs = Date.now(), staleAfterMs = 60 * 60 * 1000) {
  const sourceRows = Array.isArray(rows) ? rows : [];
  const observations = sourceRows
    .filter(row => row && typeof row.metric === 'string' && row.metric.length > 0)
    .map(row => {
      const used = finiteNonNegative(row.used);
      const limit = finiteNonNegative(row.limit_value);
      const observedAtMs = parseUtc(row.observed_at);
      const windowStartMs = parseUtc(row.window_start);
      const windowEndMs = parseUtc(row.window_end);
      const ageMs = nowMs - observedAtMs;
      const valid = used !== null
        && limit !== null
        && limit > 0
        && Number.isFinite(observedAtMs)
        && Number.isFinite(windowStartMs)
        && Number.isFinite(windowEndMs)
        && windowEndMs > windowStartMs
        && ageMs >= -5 * 60 * 1000;
      const status = !valid ? 'unverified' : ageMs > staleAfterMs ? 'stale' : 'fresh';
      const remaining = status === 'fresh' ? Math.max(0, limit - used) : null;

      return {
        providerAccountId: String(row.provider_account_id || ''),
        provider: String(row.provider || ''),
        label: String(row.label || row.provider_account_id || 'Unknown account'),
        metric: row.metric,
        used: valid ? used : null,
        limit: valid ? limit : null,
        unit: String(row.unit || ''),
        remaining,
        utilizationPercent: valid ? Number((used / limit * 100).toFixed(4)) : null,
        limitReached: valid ? used >= limit : null,
        windowStart: Number.isFinite(windowStartMs) ? new Date(windowStartMs).toISOString() : null,
        windowEnd: Number.isFinite(windowEndMs) ? new Date(windowEndMs).toISOString() : null,
        windowActive: valid ? nowMs >= windowStartMs && nowMs < windowEndMs : false,
        observedAt: Number.isFinite(observedAtMs) ? new Date(observedAtMs).toISOString() : null,
        ageSeconds: Number.isFinite(ageMs) ? Math.max(0, Math.floor(ageMs / 1000)) : null,
        status,
        source: String(row.source || ''),
      };
    });

  const unobservedAccounts = sourceRows
    .filter(row => row && (row.metric === null || row.metric === undefined || row.metric === ''))
    .map(row => ({
      providerAccountId: String(row.provider_account_id || ''),
      provider: String(row.provider || ''),
      label: String(row.label || row.provider_account_id || 'Unknown account'),
    }));

  return {
    policy: 'Provider limits are independent. Metrics are not pooled across accounts or quota types.',
    measuredCount: observations.filter(x => x.status === 'fresh' || x.status === 'stale').length,
    freshCount: observations.filter(x => x.status === 'fresh').length,
    staleCount: observations.filter(x => x.status === 'stale').length,
    unverifiedCount: observations.filter(x => x.status === 'unverified').length,
    unobservedAccountCount: unobservedAccounts.length,
    observations,
    unobservedAccounts,
    dispatchAllowed: false,
  };
}

const dashboard = () => new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Symbiotyc Cloud</title>
<style>
body{font:15px system-ui;background:#0b1020;color:#e7ecf5;margin:0;padding:24px}main{max-width:980px;margin:auto}h1{font-size:28px}
p{color:#a9b6ca}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
.card{background:#141d31;border:1px solid #283651;border-radius:12px;padding:16px;overflow-wrap:anywhere}
.muted{color:#91a0b8;font-size:13px}.pill{display:inline-block;border-radius:20px;padding:3px 9px;background:#233451;margin:3px}
.good{color:#86e0b0}.pending{color:#f2cc83}.stale{color:#f2cc83}.bad{color:#ff9b9b}
.item{padding:5px 0;border-top:1px solid #283651}.item:first-child{border-top:0}
a{color:#9bc5ff}
input,button{font:inherit;padding:8px;border-radius:8px;border:1px solid #40516f;background:#0b1020;color:#e7ecf5}button{cursor:pointer;background:#233451}
</style><main>
<h1>Symbiotyc Cloud</h1><p>Read-only infrastructure control plane · Provider quotas remain independent</p>
<form id="auth-form" class="card" style="margin:16px 0;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
<label for="api-token">Control Plane access token</label>
<input id="api-token" type="password" autocomplete="off" required placeholder="Paste API token" style="min-width:280px;flex:1">
<button type="submit">Unlock dashboard</button><span id="auth-error" class="bad" role="status"></span>
</form>
<div class="grid">
<section class="card"><div class="muted">Provider accounts</div><h2 id="providers">…</h2><div id="provider-list"></div></section>
<section class="card"><div class="muted">Registered resources</div><h2 id="resources">…</h2><div id="resource-list"></div></section>
<section class="card"><div class="muted">Agent registry</div><h2 id="agents">…</h2><div id="agent-list"></div></section>
<section class="card"><div class="muted">Quota observations</div><h2 id="quotas">…</h2><div id="quota-list"></div><p id="quota-policy" class="muted"></p></section>
</div>
<p class="muted">Scheduler is preview-only. Stale or unverified quota data is never treated as available capacity. No automatic task dispatch is enabled.</p>
<p><a href="/health">Health</a> · <a href="/v1/providers">Providers API</a> · <a href="/v1/resources">Resources API</a> · <a href="/v1/quotas">Raw quotas API</a> · <a href="/v1/quotas/summary">Quota summary API</a></p>
</main>
<script>
const el = id => document.getElementById(id);
function add(parent, value, className = "item") {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = value;
  parent.append(node);
}
function ageLabel(seconds) {
  if (!Number.isFinite(seconds)) return "age unavailable";
  if (seconds < 60) return seconds + "s old";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m old";
  return Math.floor(seconds / 3600) + "h old";
}
async function load() {
  const token = el("api-token").value.trim();
  if (!token) return;
  const paths = ["/v1/providers", "/v1/resources", "/v1/agents", "/v1/quotas/summary"];
  const [providers, resources, agents, quotas] = await Promise.all(
    paths.map(async path => {
      const response = await fetch(path, { headers: { Authorization: "Bearer " + token }, cache: "no-store" });
      if (!response.ok) throw new Error(path + " returned " + response.status);
      return response.json();
    })
  );
  el("providers").textContent = providers.providers.length;
  el("resources").textContent = resources.resources.length;
  el("agents").textContent = agents.agents.length;
  const connected = providers.providers.filter(item => item.status === "connected").length;
  add(el("provider-list"), connected + " connected | " +
    (providers.providers.length - connected) + " pending", "pill");
  providers.providers.forEach(item => add(el("provider-list"), item.label + " — " + item.status));
  resources.resources.forEach(item => add(el("resource-list"), item.name + " — " + item.status));
  agents.agents.forEach(item => add(el("agent-list"), item.name + " — " + item.status));
  el("quotas").textContent = quotas.measuredCount + " measured | " + quotas.freshCount + " fresh";
  quotas.observations.forEach(item => {
    const value = item.status === "unverified" ? "unverified"
      : item.status === "stale" ? "stale | " + item.used + " / " + item.limit + " " + item.unit
      : item.used + " / " + item.limit + " " + item.unit + " | " + ageLabel(item.ageSeconds);
    const style = item.status === "fresh" ? "good" : item.status === "stale" ? "stale" : "bad";
    add(el("quota-list"), item.label + " — " + item.metric + ": " + value, "item " + style);
  });
  if (quotas.unobservedAccountCount > 0) {
    add(el("quota-list"), quotas.unobservedAccountCount +
      " account(s) have no recorded quota observation", "muted");
  }
  el("quota-policy").textContent = quotas.policy + " Scheduler dispatch: " +
    (quotas.dispatchAllowed ? "enabled" : "disabled");
}
el("auth-form").addEventListener("submit", event => {
  event.preventDefault();
  el("auth-error").textContent = "";
  load().catch(error => { el("auth-error").textContent = error.message; });
});
</script></html>`, {
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  },
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const registryResponse = await handleWorkerRegistryRequest(request, env);
    if (registryResponse) return registryResponse;
    if (request.method === 'GET' && url.pathname === '/dashboard') return dashboard();
    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true, service: 'symbiotyc-cloud-control-plane', version: '0.4.0', database: 'd1', region: 'edge' });
    }
    if (url.pathname.startsWith('/v1/') && !authorized(request, env)) {
      return json({ ok: false, error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer' });
    }
    if (request.method === 'GET' && url.pathname === '/v1/providers') {
      const result = await env.STATE_DB.prepare('SELECT id,provider,label,status,capabilities,quota_policy,updated_at FROM provider_accounts ORDER BY provider,id').all();
      return json({ ok: true, providers: (result.results || []).map(row => ({ ...row, capabilities: parseJson(row.capabilities, []) })) });
    }
    if (request.method === 'GET' && url.pathname === '/v1/resources') {
      const result = await env.STATE_DB.prepare('SELECT id,provider_account_id,resource_type,name,region,status,metadata,updated_at FROM resources ORDER BY provider_account_id,id').all();
      return json({ ok: true, resources: (result.results || []).map(row => ({ ...row, metadata: parseJson(row.metadata) })) });
    }
    if (request.method === 'GET' && url.pathname === '/v1/agents') {
      const result = await env.STATE_DB.prepare('SELECT id,name,responsibility,status,config FROM agent_registry ORDER BY id').all();
      return json({ ok: true, agents: (result.results || []).map(row => ({ ...row, config: parseJson(row.config) })) });
    }
    if (request.method === 'GET' && (url.pathname === '/v1/quotas' || url.pathname === '/v1/quotas/summary')) {
      const result = await env.STATE_DB.prepare('SELECT p.id AS provider_account_id,p.provider,p.label,p.status,q.metric,q.used,q.limit_value,q.unit,q.window_start,q.window_end,q.observed_at,q.source FROM provider_accounts p LEFT JOIN quota_snapshots q ON q.provider_account_id=p.id ORDER BY p.provider,p.id,q.metric').all();
      const rows = result.results || [];
      if (url.pathname === '/v1/quotas/summary') return json({ ok: true, ...summarizeQuotaRows(rows) });
      return json({ ok: true, policy: 'provider limits are independent; no cross-account limit bypass', quotas: rows });
    }
    if (request.method === 'POST' && url.pathname === '/v1/failover/preview') {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'invalid_json' }, 400); }
      if (!body || typeof body.resourceId !== 'string' || !body.resourceId.trim() || body.resourceId.length > 160) {
        return json({ ok: false, error: 'invalid_resource_id' }, 400);
      }
      const sourceResult = await env.STATE_DB.prepare(
        "SELECT r.id,r.name,r.resource_type,r.status,p.status AS account_status FROM resources r LEFT JOIN provider_accounts p ON p.id=r.provider_account_id WHERE r.id=? LIMIT 1"
      ).bind(body.resourceId.trim()).first();
      if (!sourceResult) return json({ ok: false, error: 'resource_not_found' }, 404);
      const candidateResult = await env.STATE_DB.prepare(
        "SELECT r.id,r.name,r.resource_type,r.status,r.region,r.provider_account_id,p.provider,p.status AS account_status FROM resources r JOIN provider_accounts p ON p.id=r.provider_account_id WHERE r.resource_type=? AND r.id<>? AND r.status='active' AND p.status='connected' ORDER BY p.provider,r.name LIMIT 100"
      ).bind(sourceResult.resource_type, sourceResult.id).all();
      const alternatives = (candidateResult.results || []).map(({id,name,resource_type,provider,provider_account_id,region}) => ({
        id,name,resource_type,provider,provider_account_id,region,
        healthVerified:false,quotaVerified:false,executable:false
      }));
      return json({
        ok:true,
        mode:'preview-only',
        source:{id:sourceResult.id,name:sourceResult.name,resource_type:sourceResult.resource_type},
        alternatives,
        alternativeCount:alternatives.length,
        failoverAllowed:false,
        reason:alternatives.length
          ? 'Registry alternatives exist, but runtime health and provider quota are unverified.'
          : 'No connected active registry alternative of the same resource type exists.',
        policy:'Registry status is not a health check. Never fail over without independent health and quota verification.'
      });
    }
    if (request.method === 'POST' && url.pathname === '/v1/scheduler/preview') {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'invalid_json' }, 400); }
      const allowed = ['web', 'compute', 'storage', 'database', 'automation'];
      if (!body || typeof body.taskType !== 'string' || !allowed.includes(body.taskType)) return json({ ok: false, error: 'invalid_task_type' }, 400);
      const candidates = await env.STATE_DB.prepare("SELECT r.id,r.name,r.resource_type,r.status,p.provider,p.status AS account_status FROM resources r JOIN provider_accounts p ON p.id=r.provider_account_id WHERE r.status='active' AND p.status='connected'").all();
      const matches = (candidates.results || []).filter(row => body.taskType === 'compute' ? row.resource_type === 'sandbox'
        : body.taskType === 'web' ? ['worker', 'sandbox'].includes(row.resource_type)
        : body.taskType === 'database' ? row.resource_type === 'd1'
        : body.taskType === 'storage' ? row.resource_type === 'r2'
        : ['worker', 'sandbox'].includes(row.resource_type));
      return json({
        ok: true,
        mode: 'preview-only',
        taskType: body.taskType,
        eligible: matches.map(({ id, name, resource_type, provider, status }) => ({ id, name, resource_type, provider, status })),
        quotaVerified: false,
        dispatchAllowed: false,
        reason: matches.length ? 'Quota coverage is partial and authenticated dispatch is not configured; preview only.' : 'No connected resource matches this task type.',
        policy: 'Never dispatch beyond provider-enforced quotas.',
      });
    }
    if (url.pathname === '/') return json({ ok: true, service: 'Symbiotyc Cloud Control Plane', dashboard: '/dashboard' });
    return json({ ok: false, error: 'not_found' }, 404);
  },
};
