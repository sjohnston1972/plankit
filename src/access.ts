// access.ts — checks that a request really came through Cloudflare Access.
//
// Sign-in is handled entirely by Cloudflare Access (Google login, Steven only).
// When Access lets a request through, it attaches a signed token — a JWT — in
// the `Cf-Access-Jwt-Assertion` header. This file verifies that token.
//
// Plain English: Access is the bouncer at the door. This file is the second
// bouncer inside, who checks the wristband the first one handed out. We don't
// just *trust* that Access ran, because if the app were ever reachable some
// other way (a misconfigured path, a test URL) the first bouncer wouldn't be
// there. The wristband is signed with Cloudflare's private key; we check the
// signature against Cloudflare's published public keys, so it can't be forged.
//
// Checks: RS256 signature, audience (this app's Access tag), issuer (our team
// domain), expiry, token type, and that the email is Steven's. All crypto is the
// built-in Web Crypto API — no JWT library.

export interface AccessEnv {
  ACCESS_TEAM_DOMAIN: string; // e.g. https://clydeford.cloudflareaccess.com
  ACCESS_AUD: string; // the Access application's audience tag
  ACCESS_EMAIL: string; // the one email allowed in (a secret: the repo is public)
  // Local development only: there is no Access in front of `wrangler dev`, so
  // setting this to "1" in .dev.vars lets requests from this machine through.
  // It only applies when the client's IP is the loopback address, which can
  // never be true in production (see identify below).
  DEV_ACCESS_BYPASS?: string;
}

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
}

interface KeyCache {
  keys: Map<string, Promise<CryptoKey>>;
  fetchedAt: number;
}

const CACHE_MS = 60 * 60 * 1000; // refresh Cloudflare's public keys hourly
const MIN_REFETCH_MS = 30 * 1000; // ...or sooner if a token names an unknown key
const CLOCK_SKEW_S = 60;

let cache: KeyCache | null = null;

async function fetchKeys(teamDomain: string): Promise<KeyCache> {
  const res = await fetch(`${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs request failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, Promise<CryptoKey>>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA" || !jwk.kid) continue;
    keys.set(
      jwk.kid,
      crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
      )
    );
  }
  return { keys, fetchedAt: Date.now() };
}

async function keyFor(teamDomain: string, kid: string): Promise<CryptoKey | null> {
  const now = Date.now();
  if (!cache || now - cache.fetchedAt > CACHE_MS) cache = await fetchKeys(teamDomain);
  let key = cache.keys.get(kid);
  // Cloudflare rotates its signing keys; an unknown key id triggers one refetch.
  if (!key && now - cache.fetchedAt > MIN_REFETCH_MS) {
    cache = await fetchKeys(teamDomain);
    key = cache.keys.get(kid);
  }
  return key ?? null;
}

/** Forget cached keys (used by tests). */
export function resetAccessKeyCache(): void {
  cache = null;
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlToBytes(segment))) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Returns the signed-in email if the token is valid for this app, else null. */
export async function verifyAccessJwt(env: AccessEnv, token: string | null | undefined): Promise<string | null> {
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !env.ACCESS_EMAIL) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const header = decodeJson(h);
  const payload = decodeJson(p);
  if (!header || !payload) return null;
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  let key: CryptoKey | null;
  try {
    key = await keyFor(env.ACCESS_TEAM_DOMAIN, header.kid);
  } catch {
    return null;
  }
  if (!key) return null;

  let signature: Uint8Array;
  try {
    signature = b64urlToBytes(s);
  } catch {
    return null;
  }
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    new TextEncoder().encode(`${h}.${p}`)
  );
  if (!valid) return null;

  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (payload.iss !== env.ACCESS_TEAM_DOMAIN) return null;
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_S < now) return null;
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_S > now) return null;
  if (payload.type !== "app") return null;
  if (typeof payload.email !== "string") return null;
  if (payload.email.toLowerCase() !== env.ACCESS_EMAIL.toLowerCase()) return null;
  return payload.email;
}

/** The header Cloudflare Access puts its signed token in. */
export const ACCESS_HEADER = "Cf-Access-Jwt-Assertion";

const LOOPBACK = new Set(["127.0.0.1", "::1"]);

/**
 * Who is making this request? Returns their email, or null if not signed in.
 *
 * DEV_ACCESS_BYPASS is honoured only when CF-Connecting-IP is a loopback
 * address. `wrangler dev` sets that header to 127.0.0.1. In production,
 * Cloudflare's edge always overwrites it with the real visitor's IP, which
 * can't be loopback, so even if the variable were set by mistake it couldn't
 * open the live site. (The hostname is no use as a signal: wrangler dev
 * rewrites it to the production domain.)
 */
export async function identify(env: AccessEnv, req: Request): Promise<string | null> {
  if (env.DEV_ACCESS_BYPASS === "1" && LOOPBACK.has(req.headers.get("cf-connecting-ip") ?? "")) {
    return env.ACCESS_EMAIL || "dev@localhost";
  }
  return verifyAccessJwt(env, req.headers.get(ACCESS_HEADER));
}
