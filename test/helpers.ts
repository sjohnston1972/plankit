// test/helpers.ts — small shared bits for the integration tests.
//
// In production Cloudflare Access signs a token (a JWT) for every request it
// lets through. In the tests a throwaway RSA key plays Cloudflare's part: we
// answer the Worker's "give me Access's public keys" request locally, and sign
// our own tokens with the matching private key. So the Worker runs exactly the
// same checks it runs in production.

import { env, SELF } from "cloudflare:test";
import { vi } from "vitest";
import { resetAccessKeyCache } from "../src/access";

const KID = "test-kid";
let signingKey: CryptoKey | null = null;

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Make a fresh signing key and answer the Worker's certs fetch with it. */
export async function installAccessKeys(): Promise<void> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  signingKey = pair.privateKey;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const certsUrl = `${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === certsUrl) {
      return Response.json({ keys: [{ kid: KID, kty: "RSA", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });
    }
    return realFetch(input, init);
  });
  resetAccessKeyCache();
}

/** A signed Access token. Override any claim to build a bad one. */
export async function accessJwt(
  overrides: Record<string, unknown> = {},
  opts: { kid?: string; key?: CryptoKey } = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    aud: [env.ACCESS_AUD],
    iss: env.ACCESS_TEAM_DOMAIN,
    email: env.ACCESS_EMAIL,
    type: "app",
    iat: now,
    nbf: now,
    exp: now + 3600,
    ...overrides,
  };
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  const header = { alg: "RS256", kid: opts.kid ?? KID, typ: "JWT" };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    opts.key ?? signingKey!,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${b64url(new Uint8Array(sig))}`;
}

/** Set up Access keys and return a valid token for the allowed email. */
export async function login(): Promise<string> {
  await installAccessKeys();
  return accessJwt();
}

/** Fetch a path on the Worker as the signed-in user. */
export function authed(token: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cf-Access-Jwt-Assertion", token);
  return SELF.fetch(`https://plankit.test${path}`, { ...init, headers, redirect: "manual" });
}

/** Fetch a path with no Access token at all. */
export function anon(path: string, init: RequestInit = {}) {
  return SELF.fetch(`https://plankit.test${path}`, { ...init, redirect: "manual" });
}
