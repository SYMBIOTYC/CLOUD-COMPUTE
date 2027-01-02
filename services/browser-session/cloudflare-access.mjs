const MAX_ACCESS_TOKEN_AGE_SECONDS = 24 * 60 * 60;
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const jwksCache = new Map();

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

function normalizeTeamDomain(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password
        || url.port || url.pathname !== "/" || url.search || url.hash
        || !url.hostname.endsWith(".cloudflareaccess.com")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

async function loadJwks(teamDomain, { jwks, fetchImpl, nowMs, forceRefresh = false }) {
  if (jwks && Array.isArray(jwks.keys)) return jwks;
  const cached = jwksCache.get(teamDomain);
  if (!forceRefresh && cached && nowMs - cached.cachedAt < JWKS_CACHE_TTL_MS) {
    return cached.value;
  }
  const response = await fetchImpl(teamDomain + "/cdn-cgi/access/certs", {
    headers: { accept: "application/json" },
    cf: { cacheTtl: 300 },
  });
  if (!response?.ok) throw new Error("Cloudflare Access JWKS fetch failed");
  const loaded = await response.json();
  if (!loaded || !Array.isArray(loaded.keys)) throw new Error("Invalid Cloudflare Access JWKS");
  jwksCache.set(teamDomain, { value: loaded, cachedAt: nowMs });
  return loaded;
}

export async function verifyCloudflareAccessJwt(token, options = {}) {
  const {
    teamDomain: configuredTeamDomain,
    audience,
    jwks,
    cryptoImpl = globalThis.crypto,
    fetchImpl = globalThis.fetch,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = options;
  const teamDomain = normalizeTeamDomain(configuredTeamDomain);

  if (typeof token !== "string" || token.length > 16384 || !teamDomain
      || typeof audience !== "string" || !audience.trim()
      || !cryptoImpl?.subtle?.importKey || typeof fetchImpl !== "function") return null;

  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = decodeJsonPart(parts[0]);
    const claims = decodeJsonPart(parts[1]);
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return null;

    const issuedAt = claims.iat;
    const expiresAt = claims.exp;
    const notBefore = claims.nbf === undefined ? 0 : claims.nbf;
    if (claims.iss !== teamDomain
        || !audienceMatches(claims.aud, audience)
        || typeof claims.sub !== "string"
        || !claims.sub.trim()
        || claims.sub.length > 255
        || typeof claims.email !== "string"
        || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claims.email.trim())
        || typeof issuedAt !== "number" || !Number.isFinite(issuedAt)
        || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)
        || typeof notBefore !== "number" || !Number.isFinite(notBefore)
        || expiresAt <= issuedAt
        || expiresAt - issuedAt > MAX_ACCESS_TOKEN_LIFETIME_SECONDS
        || notBefore > nowSeconds + 60
        || expiresAt <= nowSeconds
        || issuedAt > nowSeconds + 60
        || nowSeconds - issuedAt > MAX_ACCESS_TOKEN_AGE_SECONDS) return null;

    let keySet = await loadJwks(teamDomain, { jwks, fetchImpl, nowMs: nowSeconds * 1000 });
    let jwk = keySet.keys.find(key => key.kid === header.kid && key.kty === "RSA"
      && (!key.use || key.use === "sig") && (!key.alg || key.alg === "RS256"));
    if (!jwk && !jwks) {
      keySet = await loadJwks(teamDomain, { fetchImpl, nowMs: nowSeconds * 1000, forceRefresh: true });
      jwk = keySet.keys.find(key => key.kid === header.kid && key.kty === "RSA"
        && (!key.use || key.use === "sig") && (!key.alg || key.alg === "RS256"));
    }
    if (!jwk) return null;

    const publicKey = await cryptoImpl.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signature = decodeBase64Url(parts[2]);
    const signedContent = new TextEncoder().encode(parts[0] + "." + parts[1]);
    const valid = await cryptoImpl.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      signature,
      signedContent,
    );
    if (!valid) return null;

    return {
      subject: claims.sub,
      email: claims.email.trim().toLowerCase(),
    };
  } catch {
    return null;
  }
}
