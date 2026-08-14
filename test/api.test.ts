// Integration tests for the Worker's API.
//
// These run the real src/index.ts inside workerd against a real (locally
// simulated) D1 and R2, so they exercise the actual SQL and the actual R2
// reads/writes — not stubs. Each test logs in through /api/login exactly as
// the browser does.

import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeAll } from "vitest";
import { login, authed, anon, TEST_PASSWORD } from "./helpers";

let cookie: string;

beforeAll(async () => {
  cookie = await login();
});

/** Create a text item and return its id. */
async function makeNote(folder: string, text: string): Promise<number> {
  const res = await authed(cookie, "/api/items/text", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder, text }),
  });
  expect(res.status).toBe(200);
  return (await res.json<{ id: number }>()).id;
}

/** Upload a file item and return its id. */
async function makeFile(folder: string, filename: string, body: string, type = "text/plain") {
  const form = new FormData();
  form.set("folder", folder);
  form.set("file", new File([body], filename, { type }));
  const res = await authed(cookie, "/api/items/file", { method: "POST", body: form });
  return { status: res.status, json: await res.json<{ id?: number; error?: string }>() };
}

// ── auth gating ─────────────────────────────────────────────────────────────

describe("authentication", () => {
  it("rejects the wrong password", async () => {
    const res = await anon("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "not-the-password" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBe(null);
  });

  it("accepts the right password and issues an HttpOnly cookie", async () => {
    const res = await anon("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("answers /api/me honestly with and without a session", async () => {
    expect(await (await anon("/api/me")).json()).toEqual({ authenticated: false });
    expect(await (await authed(cookie, "/api/me")).json()).toEqual({ authenticated: true });
  });

  it("locks every other /api route behind the cookie", async () => {
    for (const path of ["/api/folders", "/api/trash", "/api/search?q=x", "/api/files/1"]) {
      const res = await anon(path);
      expect(res.status, path).toBe(401);
      expect(await res.json(), path).toEqual({ error: "Not authenticated" });
    }
  });

  it("rejects a forged session cookie", async () => {
    const res = await SELF.fetch("https://plankit.test/api/folders", {
      headers: { Cookie: "plankit_session=99999999999.fakesignature" },
    });
    expect(res.status).toBe(401);
  });
});

// ── the item lifecycle ──────────────────────────────────────────────────────

describe("item lifecycle", () => {
  it("creates a folder on the fly when a note is dropped into it", async () => {
    await makeNote("Ideas", "first idea");
    const { folders } = await (await authed(cookie, "/api/folders")).json<{
      folders: { name: string; item_count: number }[];
    }>();
    const ideas = folders.find((f) => f.name === "Ideas");
    expect(ideas).toBeTruthy();
    expect(ideas!.item_count).toBe(1);
  });

  it("edits an item's title and text", async () => {
    const id = await makeNote("Ideas", "draft");
    const res = await authed(cookie, `/api/items/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "My note", text: "final" }),
    });
    expect(res.status).toBe(200);

    const row = await env.DB.prepare("SELECT title, text_content FROM items WHERE id = ?")
      .bind(id)
      .first<{ title: string; text_content: string }>();
    expect(row).toEqual({ title: "My note", text_content: "final" });
  });

  it("moves an item to the trash, restores it, then purges it for good", async () => {
    const id = await makeNote("Ideas", "temporary");

    // Trash it.
    expect((await authed(cookie, `/api/items/${id}`, { method: "DELETE" })).status).toBe(200);
    const { items: trashed } = await (await authed(cookie, "/api/trash")).json<{
      items: { id: number }[];
    }>();
    expect(trashed.some((i) => i.id === id)).toBe(true);

    // Restore it — it leaves the trash.
    expect(
      (await authed(cookie, `/api/items/${id}/restore`, { method: "POST" })).status
    ).toBe(200);
    const { items: afterRestore } = await (await authed(cookie, "/api/trash")).json<{
      items: { id: number }[];
    }>();
    expect(afterRestore.some((i) => i.id === id)).toBe(false);

    // Purge it — the row is gone.
    expect(
      (await authed(cookie, `/api/items/${id}?purge=1`, { method: "DELETE" })).status
    ).toBe(200);
    expect(await env.DB.prepare("SELECT id FROM items WHERE id = ?").bind(id).first()).toBe(null);
  });

  it("returns 404 for an item that doesn't exist and 400 for a nonsense id", async () => {
    expect((await authed(cookie, "/api/items/999999", { method: "DELETE" })).status).toBe(404);
    const bad = await authed(cookie, "/api/items/abc", { method: "DELETE" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Bad id" });
  });

  it("finds notes by their text", async () => {
    await makeNote("Ideas", "a memorable pangolin appears");
    const { items } = await (await authed(cookie, "/api/search?q=pangolin")).json<{
      items: { text_content: string }[];
    }>();
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].text_content).toContain("pangolin");
  });
});

// ── files ───────────────────────────────────────────────────────────────────

describe("file upload and serving", () => {
  it("stores the blob in R2 and serves it back with its original name", async () => {
    const { status, json } = await makeFile("Docs", "my report (final).txt", "hello file");
    expect(status).toBe(200);

    const res = await authed(cookie, `/api/files/${json.id}?download`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello file");

    // Regression for issue #1 — the name comes back unmangled.
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd).toContain('filename="my report (final).txt"');
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("rejects a file over the upload limit with a clear message", async () => {
    // The test limit is 1 KB (see vitest.config.mts).
    const { status, json } = await makeFile("Docs", "big.txt", "x".repeat(2000));
    expect(status).toBe(413);
    expect(json.error).toMatch(/too large/i);
  });

  it("validates ids on the blob routes instead of throwing (issue #2)", async () => {
    for (const path of ["/api/files/abc", "/api/thumbs/abc", "/api/files/1.5"]) {
      const res = await authed(cookie, path);
      expect(res.status, path).toBe(400);
      expect(await res.json(), path).toEqual({ error: "Bad id" });
    }
  });

  it("404s for a valid id that has no blob", async () => {
    expect((await authed(cookie, "/api/files/999999")).status).toBe(404);
    expect((await authed(cookie, "/api/thumbs/999999")).status).toBe(404);
  });

  it("never serves an uploaded HTML file inline", async () => {
    const { json } = await makeFile("Docs", "evil.html", "<script>alert(1)</script>", "text/html");
    const res = await authed(cookie, `/api/files/${json.id}`);
    expect(res.headers.get("Content-Disposition")).toContain("attachment");
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
  });
});

// ── share links ─────────────────────────────────────────────────────────────

describe("share links", () => {
  it("creates a link that strangers can open without logging in", async () => {
    const id = await makeNote("Shared", "a public note");
    const res = await authed(cookie, `/api/items/${id}/share`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const { token, expires_at } = await res.json<{ token: string; expires_at: string | null }>();
    expect(expires_at).toBe(null); // no expiry requested

    const shared = await anon(`/s/${token}`);
    expect(shared.status).toBe(200);
    expect(await shared.text()).toContain("a public note");
  });

  it("records an expiry when one is asked for, and 410s once it passes", async () => {
    const id = await makeNote("Shared", "temporary note");
    const { token, expires_at } = await (
      await authed(cookie, `/api/items/${id}/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hours: 24 }),
      })
    ).json<{ token: string; expires_at: string | null }>();
    expect(expires_at).toBeTruthy();
    expect((await anon(`/s/${token}`)).status).toBe(200);

    // Wind the expiry into the past rather than waiting 24 hours.
    await env.DB.prepare("UPDATE shares SET expires_at = datetime('now', '-1 hour') WHERE token = ?")
      .bind(token)
      .run();
    expect((await anon(`/s/${token}`)).status).toBe(410);
  });

  it("lists and revokes links", async () => {
    const id = await makeNote("Shared", "revocable");
    const { token } = await (
      await authed(cookie, `/api/items/${id}/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json<{ token: string }>();

    const { shares } = await (await authed(cookie, `/api/items/${id}/shares`)).json<{
      shares: { token: string; url: string }[];
    }>();
    expect(shares.map((s) => s.token)).toContain(token);
    expect(shares[0].url).toContain(`/s/${token}`);

    expect((await authed(cookie, `/api/shares/${token}`, { method: "DELETE" })).status).toBe(200);
    expect((await anon(`/s/${token}`)).status).toBe(404);
  });

  it("won't share a trashed item", async () => {
    const id = await makeNote("Shared", "about to be binned");
    await authed(cookie, `/api/items/${id}`, { method: "DELETE" });
    const res = await authed(cookie, `/api/items/${id}/share`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
  });

  it("serves a shared file under its real name", async () => {
    const { json } = await makeFile("Shared", "Übersicht.txt", "shared bytes");
    const { token } = await (
      await authed(cookie, `/api/items/${json.id}/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json<{ token: string }>();

    const res = await anon(`/s/${token}?download`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("shared bytes");
    const utf8 = /filename\*=UTF-8''(\S+)/.exec(res.headers.get("Content-Disposition")!)![1];
    expect(decodeURIComponent(utf8)).toBe("Übersicht.txt");
  });
});

// ── the PWA share target (issue #3) ─────────────────────────────────────────

describe("PWA share target", () => {
  function shareForm(fields: Record<string, string>, files: File[] = []) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    for (const f of files) form.append("files", f);
    return form;
  }

  it("redirects an unauthenticated share to the app instead of dead-ending on JSON", async () => {
    const res = await anon("/api/share-target", {
      method: "POST",
      body: shareForm({ text: "hello from my phone" }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?share=login");
    // Crucially, NOT a JSON error body.
    expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
  });

  it("stows shared text in the Inbox and reports success", async () => {
    const res = await authed(cookie, "/api/share-target", {
      method: "POST",
      body: shareForm({ title: "A link", url: "https://example.com" }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?shared=1&skipped=0");

    const row = await env.DB.prepare(
      `SELECT i.text_content FROM items i JOIN folders f ON f.id = i.folder_id
       WHERE f.name = 'Inbox' ORDER BY i.id DESC LIMIT 1`
    ).first<{ text_content: string }>();
    expect(row?.text_content).toBe("A link\nhttps://example.com");
  });

  it("reports oversized files as skipped rather than dropping them silently", async () => {
    const res = await authed(cookie, "/api/share-target", {
      method: "POST",
      body: shareForm({}, [
        new File(["small"], "ok.txt", { type: "text/plain" }),
        new File(["x".repeat(2000)], "huge.txt", { type: "text/plain" }),
      ]),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?shared=1&skipped=1");

    // The one that fitted really was stored.
    const stored = await env.DB.prepare(
      `SELECT filename FROM items WHERE filename IN ('ok.txt', 'huge.txt')`
    ).all<{ filename: string }>();
    expect(stored.results.map((r: { filename: string }) => r.filename)).toEqual(["ok.txt"]);
  });

  it("says so when a share contained nothing at all", async () => {
    const res = await authed(cookie, "/api/share-target", { method: "POST", body: shareForm({}) });
    expect(res.headers.get("location")).toBe("/?shared=0&skipped=0");
  });
});

// ── error handling (issue #2) ───────────────────────────────────────────────

describe("error handling", () => {
  it("returns a JSON body, not plain text, when a route throws", async () => {
    // A body that claims to be multipart but isn't makes formData() throw
    // inside the upload handler. Before the onError handler existed this fell
    // through to Hono's default: a plain-text 500 the frontend couldn't read,
    // so the UI could only manage "Request failed (500)".
    const res = await authed(cookie, "/api/items/file", {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=nonsense" },
      body: "this is not a multipart body at all",
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "Internal error" });
  });

  it("handles a malformed JSON body as a 400, not a crash", async () => {
    const res = await authed(cookie, "/api/items/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "this is not json",
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("serves the SPA for unknown paths rather than erroring", async () => {
    const res = await SELF.fetch("https://plankit.test/some/spa/route");
    expect(res.status).toBe(200);
  });
});
