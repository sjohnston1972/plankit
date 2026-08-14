// Unit tests for src/auth.ts — the password hashing and the signed session
// cookie. This is the code that keeps everyone else out, so it gets the most
// thorough treatment: every exported function, and the failure cases matter
// more than the happy path.

import { describe, it, expect } from "vitest";
import {
  hashPassword,
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  sessionCookieHeader,
  clearSessionCookieHeader,
  SESSION_COOKIE,
} from "../src/auth";

const SECRET = "a-test-signing-secret";

describe("password hashing", () => {
  it("accepts the correct password", async () => {
    const stored = await hashPassword("correct horse battery staple");
    expect(await verifyPassword("correct horse battery staple", stored)).toBe(true);
  });

  it("rejects the wrong password", async () => {
    const stored = await hashPassword("correct horse battery staple");
    expect(await verifyPassword("Correct horse battery staple", stored)).toBe(false);
    expect(await verifyPassword("", stored)).toBe(false);
  });

  it("salts each hash, so the same password stores differently every time", async () => {
    const a = await hashPassword("same");
    const b = await hashPassword("same");
    expect(a).not.toBe(b);
    // ...but both still verify.
    expect(await verifyPassword("same", a)).toBe(true);
    expect(await verifyPassword("same", b)).toBe(true);
  });

  it("stores in the documented pbkdf2$iterations$salt$hash format", async () => {
    const parts = (await hashPassword("x")).split("$");
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe("pbkdf2");
    expect(parts[1]).toBe("100000");
  });

  it("rejects a malformed stored hash instead of trusting it", async () => {
    expect(await verifyPassword("x", "")).toBe(false);
    expect(await verifyPassword("x", "notahash")).toBe(false);
    expect(await verifyPassword("x", "bcrypt$100000$c2FsdA==$aGFzaA==")).toBe(false);
    // Non-numeric iteration count.
    expect(await verifyPassword("x", "pbkdf2$abc$c2FsdA==$aGFzaA==")).toBe(false);
    // Too many fields.
    expect(await verifyPassword("x", "pbkdf2$100000$c2FsdA==$aGFzaA==$extra")).toBe(false);
  });

  it("handles unicode passwords", async () => {
    const stored = await hashPassword("pässwörd–✓");
    expect(await verifyPassword("pässwörd–✓", stored)).toBe(true);
    expect(await verifyPassword("passwörd–✓", stored)).toBe(false);
  });
});

describe("session tokens", () => {
  const NOW = 1_700_000_000_000; // fixed clock so expiry maths is deterministic
  const DAY = 24 * 60 * 60 * 1000;

  it("round-trips a freshly issued token", async () => {
    const token = await createSessionToken(SECRET, NOW);
    expect(await verifySessionToken(SECRET, token, NOW)).toBe(true);
  });

  it("is still valid a day later, and expired after 30 days", async () => {
    const token = await createSessionToken(SECRET, NOW);
    expect(await verifySessionToken(SECRET, token, NOW + DAY)).toBe(true);
    expect(await verifySessionToken(SECRET, token, NOW + 29 * DAY)).toBe(true);
    expect(await verifySessionToken(SECRET, token, NOW + 31 * DAY)).toBe(false);
  });

  it("rejects a token signed with a different secret", async () => {
    const token = await createSessionToken(SECRET, NOW);
    expect(await verifySessionToken("some-other-secret", token, NOW)).toBe(false);
  });

  it("rejects a tampered expiry — the whole point of signing it", async () => {
    const token = await createSessionToken(SECRET, NOW);
    const [, sig] = token.split(".");
    const farFuture = Math.floor(NOW / 1000) + 10 * 365 * 24 * 60 * 60;
    expect(await verifySessionToken(SECRET, `${farFuture}.${sig}`, NOW)).toBe(false);
  });

  it("rejects a tampered signature", async () => {
    const token = await createSessionToken(SECRET, NOW);
    const [payload, sig] = token.split(".");
    const flipped = sig[0] === "A" ? "B" + sig.slice(1) : "A" + sig.slice(1);
    expect(await verifySessionToken(SECRET, `${payload}.${flipped}`, NOW)).toBe(false);
  });

  it("rejects structurally broken tokens without throwing", async () => {
    expect(await verifySessionToken(SECRET, "", NOW)).toBe(false);
    expect(await verifySessionToken(SECRET, "no-dot-here", NOW)).toBe(false);
    expect(await verifySessionToken(SECRET, "1700000000.", NOW)).toBe(false);
    expect(await verifySessionToken(SECRET, ".", NOW)).toBe(false);
  });
});

describe("cookie headers", () => {
  it("sets an HttpOnly, Secure, SameSite cookie on login", async () => {
    const header = sessionCookieHeader(await createSessionToken(SECRET, Date.now()));
    expect(header).toContain(`${SESSION_COOKIE}=`);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/");
  });

  it("expires the cookie immediately on logout", () => {
    const header = clearSessionCookieHeader();
    expect(header).toContain(`${SESSION_COOKIE}=;`);
    expect(header).toContain("Max-Age=0");
    expect(header).toContain("HttpOnly");
  });
});
