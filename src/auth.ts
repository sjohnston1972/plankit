// auth.ts — password hashing and session cookies, using only the built-in
// Web Crypto API (no third-party crypto libraries).
//
// Two separate jobs:
//  1. Passwords are stored as a one-way PBKDF2 hash. We never keep the plain
//     password. On login we re-hash what was typed and compare.
//  2. The login cookie is *signed* with HMAC so the browser can't forge it.
//     The cookie itself just says "this session is valid until <time>".

const encoder = new TextEncoder();

// ── helpers: bytes <-> base64 ────────────────────────────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Constant-time comparison so we don't leak timing information.
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ── password hashing (PBKDF2-HMAC-SHA256) ────────────────────────────────────

// Cloudflare's production Web Crypto caps PBKDF2 at 100,000 iterations.
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    HASH_BYTES * 8
  );
  return new Uint8Array(bits);
}

/** Produce a storable hash string: `pbkdf2$<iterations>$<saltB64>$<hashB64>`. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

/** Check a plain password against a stored `pbkdf2$...` string. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations)) return false;
  const salt = base64ToBytes(parts[2]);
  const expected = base64ToBytes(parts[3]);
  const actual = await pbkdf2(password, salt, iterations);
  return timingSafeEqual(actual, expected);
}

// ── session cookie (HMAC-signed) ─────────────────────────────────────────────

export const SESSION_COOKIE = "plankit_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/** Create a signed cookie value of the form `<expiryEpoch>.<signatureB64>`. */
export async function createSessionToken(secret: string, now: number): Promise<string> {
  const exp = Math.floor(now / 1000) + SESSION_TTL_SECONDS;
  const payload = String(exp);
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return `${payload}.${bytesToBase64(new Uint8Array(sig))}`;
}

/** Verify a cookie value: signature must match and the session must not be expired. */
export async function verifySessionToken(secret: string, token: string, now: number): Promise<boolean> {
  const dot = token.lastIndexOf(".");
  if (dot < 0) return false;
  const payload = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);

  const key = await hmacKey(secret);
  let providedSig: Uint8Array;
  try {
    providedSig = base64ToBytes(sigB64);
  } catch {
    return false;
  }
  const valid = await crypto.subtle.verify("HMAC", key, providedSig, encoder.encode(payload));
  if (!valid) return false;

  const exp = parseInt(payload, 10);
  if (!Number.isFinite(exp)) return false;
  return Math.floor(now / 1000) < exp;
}

/** The Set-Cookie header value for a fresh login. */
export function sessionCookieHeader(token: string): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ].join("; ");
}

/** The Set-Cookie header value that clears the session (logout). */
export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
