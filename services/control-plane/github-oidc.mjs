const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
const MAX_TOKEN_AGE_SECONDS = 10 * 60;
let cachedJwks = null;
let cachedJwksAt = 0;

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function decodeJsonPart(value) {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
}

function audienceMatches(actual, expected) {
  return Array.isArray(actual) ? actual.includes(expected) : actual === expected;
}

async function loadJwks({ jwks, fetchImpl, nowMs }) {
  if (jwks && Array.isArray(jwks.keys)) return jwks;
  if (cachedJwks && nowMs - cachedJwksAt < 5 * 60 * 1000) return cachedJwks;
  const response = await fetchImpl(GITHUB_JWKS_URL, {
    headers: { accept: "application/json" },
    cf: { cacheTtl: 300 },
  });
  if (!response?.ok) throw new Error("GitHub OIDC JWKS fetch failed");
  const loaded = await response.json();
  if (!loaded || !Array.isArray(loaded.keys)) throw new Error("Invalid GitHub OIDC JWKS");
  cachedJwks = loaded;
  cachedJwksAt = nowMs;
  return loaded;
}

export async function verifyGitHubActionsOidc(token, options = {}) {
  const {
    audience,
    repository,
    ref,
    workflowRef,
    subject,
    repositoryId,
    allowedEvents = ["push", "workflow_dispatch", "schedule"],
    jwks,
    cryptoImpl = globalThis.crypto,
    fetchImpl = globalThis.fetch,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = options;

  if (typeof token !== "string" || token.length > 16384
      || !audience || !repository || !ref || !workflowRef
      || !cryptoImpl?.subtle?.importKey || typeof fetchImpl !== "function") {
    return false;
  }

  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const header = decodeJsonPart(parts[0]);
    const claims = decodeJsonPart(parts[1]);
    if (header.alg !== "RS256" || typeof header.kid !== "string") return false;

    const expectedSubject = typeof subject === "string" && subject.length > 0
      ? subject
      : `repo:${repository}:ref:${ref}`;
    const issuedAt = claims.iat;
    const expiresAt = claims.exp;
    const notBefore = claims.nbf === undefined ? 0 : claims.nbf;
    if (claims.iss !== GITHUB_ISSUER
        || !audienceMatches(claims.aud, audience)
        || claims.sub !== expectedSubject
        || claims.repository !== repository
        || (repositoryId !== undefined && String(claims.repository_id) !== String(repositoryId))
        || claims.ref !== ref
        || claims.workflow_ref !== workflowRef
        || !Array.isArray(allowedEvents) || !allowedEvents.includes(claims.event_name)
        || typeof issuedAt !== "number"
        || !Number.isFinite(issuedAt)
        || typeof expiresAt !== "number"
        || !Number.isFinite(expiresAt)
        || typeof notBefore !== "number"
        || !Number.isFinite(notBefore)
        || expiresAt <= issuedAt
        || notBefore >= expiresAt
        || expiresAt <= nowSeconds
        || issuedAt > nowSeconds + 60
        || nowSeconds - issuedAt > MAX_TOKEN_AGE_SECONDS
        || notBefore > nowSeconds + 60) {
      return false;
    }

    const keySet = await loadJwks({ jwks, fetchImpl, nowMs: nowSeconds * 1000 });
    const jwk = keySet.keys.find(key => key.kid === header.kid && key.kty === "RSA");
    if (!jwk) return false;

    const publicKey = await cryptoImpl.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signature = decodeBase64Url(parts[2]);
    const signedContent = new TextEncoder().encode(parts[0] + "." + parts[1]);
    return await cryptoImpl.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, signature, signedContent);
  } catch {
    return false;
  }
}
