const WORKER_TOKEN_PATTERN = /^swk_[A-Za-z0-9_-]{43}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function isWorkerToken(value) {
  return typeof value === "string" && WORKER_TOKEN_PATTERN.test(value);
}

export function parseBearerToken(headerValue) {
  if (typeof headerValue !== "string") return null;
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(headerValue);
  if (!match || !isWorkerToken(match[1])) return null;
  return match[1];
}

export async function hashWorkerToken(token, cryptoImpl = globalThis.crypto) {
  if (!isWorkerToken(token)) throw new TypeError("Invalid worker token format");
  if (!cryptoImpl?.subtle?.digest) throw new Error("Web Crypto SHA-256 is unavailable");
  const digest = await cryptoImpl.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function generateWorkerCredential(cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.getRandomValues || !cryptoImpl?.subtle?.digest) {
    throw new Error("Web Crypto secure random and SHA-256 are required");
  }
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCharCode(...bytes));
  const token = "swk_" + base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return { token, tokenHash: await hashWorkerToken(token, cryptoImpl) };
}

export function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) {
    return false;
  }
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

export async function verifyWorkerToken(token, expectedHash, cryptoImpl = globalThis.crypto) {
  if (!isWorkerToken(token) || typeof expectedHash !== "string" || !SHA256_HEX_PATTERN.test(expectedHash)) {
    return false;
  }
  const actualHash = await hashWorkerToken(token, cryptoImpl);
  return constantTimeEqual(actualHash, expectedHash);
}
