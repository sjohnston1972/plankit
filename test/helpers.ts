// test/helpers.ts — small shared bits for the integration tests.

import { SELF } from "cloudflare:test";
import { expect } from "vitest";

/** The plain password whose PBKDF2 hash is wired into vitest.config.ts. */
export const TEST_PASSWORD = "test-password";

/**
 * Log in and return the session cookie, ready to pass as a Cookie header.
 * Every authenticated request in the tests goes through this.
 */
export async function login(password = TEST_PASSWORD): Promise<string> {
  const res = await SELF.fetch("https://plankit.test/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0];
}

/** Fetch a path on the Worker, carrying a session cookie. */
export function authed(cookie: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cookie", cookie);
  return SELF.fetch(`https://plankit.test${path}`, { ...init, headers, redirect: "manual" });
}

/** Fetch a path with no session at all. */
export function anon(path: string, init: RequestInit = {}) {
  return SELF.fetch(`https://plankit.test${path}`, { ...init, redirect: "manual" });
}
