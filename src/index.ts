// index.ts — the whole plankit backend.
//
// A single Cloudflare Worker running Hono (a tiny router). It does three things:
//   1. Auth: a single-password login that sets a signed session cookie.
//   2. Folders + items: a small JSON API backed by D1 (the index) and R2 (blobs).
//   3. Serving files/thumbnails back out of R2.
// The frontend (static files in /public) is served by Cloudflare directly; this
// Worker only ever sees /api/* requests (see wrangler.jsonc -> run_worker_first).

import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import {
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  sessionCookieHeader,
  clearSessionCookieHeader,
  SESSION_COOKIE,
} from "./auth";

type Bindings = {
  DB: D1Database;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  AUTH_PASSWORD_HASH: string;
  SESSION_SECRET: string;
  MAX_UPLOAD_BYTES: string;
};

const app = new Hono<{ Bindings: Bindings }>();

// ── helpers ──────────────────────────────────────────────────────────────────

const now = () => Date.now();

function maxUpload(env: Bindings): number {
  const n = parseInt(env.MAX_UPLOAD_BYTES ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 25 * 1024 * 1024;
}

/** Look up a folder by name, creating it on the fly if it doesn't exist. */
async function getOrCreateFolder(db: D1Database, name: string): Promise<{ id: number; name: string }> {
  const clean = name.trim();
  if (!clean) throw new Error("Folder name cannot be empty");

  const existing = await db
    .prepare("SELECT id, name FROM folders WHERE name = ?")
    .bind(clean)
    .first<{ id: number; name: string }>();
  if (existing) return existing;

  await db.prepare("INSERT OR IGNORE INTO folders (name) VALUES (?)").bind(clean).run();
  const row = await db
    .prepare("SELECT id, name FROM folders WHERE name = ?")
    .bind(clean)
    .first<{ id: number; name: string }>();
  if (!row) throw new Error("Failed to create folder");
  return row;
}

/** Best-effort delete of an R2 object; never throws. */
async function deleteBlob(bucket: R2Bucket, key: string | null | undefined): Promise<void> {
  if (!key) return;
  try {
    await bucket.delete(key);
  } catch {
    /* ignore — the index row is the source of truth */
  }
}

// A slug-safe version of a folder name for use inside R2 keys.
function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "misc";
}

// ── auth middleware: everything under /api needs a valid session ─────────────
// ...except the login check itself and the "am I logged in?" probe.

const PUBLIC_PATHS = new Set(["/api/login", "/api/me"]);

app.use("/api/*", async (c, next) => {
  if (PUBLIC_PATHS.has(c.req.path)) return next();

  const token = getCookie(c, SESSION_COOKIE);
  if (!token || !(await verifySessionToken(c.env.SESSION_SECRET, token, now()))) {
    return c.json({ error: "Not authenticated" }, 401);
  }
  return next();
});

// ── auth routes ──────────────────────────────────────────────────────────────

app.post("/api/login", async (c) => {
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: undefined }));
  if (!password || typeof password !== "string") {
    return c.json({ error: "Password required" }, 400);
  }
  const ok = await verifyPassword(password, c.env.AUTH_PASSWORD_HASH);
  if (!ok) return c.json({ error: "Incorrect password" }, 401);

  const token = await createSessionToken(c.env.SESSION_SECRET, now());
  c.header("Set-Cookie", sessionCookieHeader(token));
  return c.json({ ok: true });
});

app.post("/api/logout", (c) => {
  c.header("Set-Cookie", clearSessionCookieHeader());
  return c.json({ ok: true });
});

// Lightweight probe used by the frontend on load to decide login vs app.
app.get("/api/me", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  const authed = !!token && (await verifySessionToken(c.env.SESSION_SECRET, token, now()));
  return c.json({ authenticated: authed });
});

// ── folders ──────────────────────────────────────────────────────────────────

app.get("/api/folders", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT f.id, f.name, f.created_at,
            COUNT(i.id) AS item_count,
            MAX(i.created_at) AS last_item_at
     FROM folders f
     LEFT JOIN items i ON i.folder_id = f.id AND i.deleted_at IS NULL
     GROUP BY f.id
     ORDER BY COALESCE(MAX(i.created_at), f.created_at) DESC`
  ).all();
  return c.json({ folders: results });
});

app.post("/api/folders", async (c) => {
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: undefined }));
  if (!name || !name.trim()) return c.json({ error: "Folder name required" }, 400);
  const folder = await getOrCreateFolder(c.env.DB, name);
  return c.json({ folder });
});

// Rename a folder. (Existing files keep their R2 keys, so nothing moves.)
app.post("/api/folders/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: undefined }));
  const clean = (name || "").trim();
  if (!clean) return c.json({ error: "Folder name required" }, 400);

  const dupe = await c.env.DB.prepare("SELECT id FROM folders WHERE name = ? AND id <> ?")
    .bind(clean, id)
    .first();
  if (dupe) return c.json({ error: "A folder with that name already exists" }, 409);

  await c.env.DB.prepare("UPDATE folders SET name = ? WHERE id = ?").bind(clean, id).run();
  return c.json({ ok: true, name: clean });
});

app.delete("/api/folders/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  // Clean up every R2 blob belonging to this folder, then drop the rows.
  const { results } = await c.env.DB.prepare(
    "SELECT file_key, thumb_key FROM items WHERE folder_id = ?"
  )
    .bind(id)
    .all<{ file_key: string | null; thumb_key: string | null }>();
  for (const row of results) {
    await deleteBlob(c.env.BUCKET, row.file_key);
    await deleteBlob(c.env.BUCKET, row.thumb_key);
  }
  await c.env.DB.prepare("DELETE FROM items WHERE folder_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM folders WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// ── items ──────────────────────────────────────────────────────────────────

// Search items by name, text, or filename across all (non-trashed) folders.
app.get("/api/search", async (c) => {
  const raw = (c.req.query("q") || "").trim();
  if (!raw) return c.json({ items: [] });
  const like = "%" + raw.replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";
  const { results } = await c.env.DB.prepare(
    `SELECT i.id, i.type, i.title, i.text_content, i.filename, i.mime_type,
            i.size_bytes, i.thumb_key, i.created_at, i.folder_id, f.name AS folder_name
     FROM items i JOIN folders f ON f.id = i.folder_id
     WHERE i.deleted_at IS NULL
       AND ( i.title LIKE ?1 ESCAPE '\\'
          OR i.text_content LIKE ?1 ESCAPE '\\'
          OR i.filename LIKE ?1 ESCAPE '\\' )
     ORDER BY i.created_at DESC
     LIMIT 100`
  )
    .bind(like)
    .all();
  return c.json({ items: results });
});

app.get("/api/folders/:id/items", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  const folder = await c.env.DB.prepare("SELECT id, name, created_at FROM folders WHERE id = ?")
    .bind(id)
    .first();
  if (!folder) return c.json({ error: "Folder not found" }, 404);

  const { results } = await c.env.DB.prepare(
    `SELECT id, type, title, text_content, filename, mime_type, size_bytes, thumb_key, created_at
     FROM items WHERE folder_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC`
  )
    .bind(id)
    .all();
  return c.json({ folder, items: results });
});

// Add a text note. Auto-creates the folder if needed.
app.post("/api/items/text", async (c) => {
  const { folder, text } = await c.req
    .json<{ folder?: string; text?: string }>()
    .catch(() => ({ folder: undefined, text: undefined }));
  if (!folder || !folder.trim()) return c.json({ error: "Folder required" }, 400);
  if (!text || !text.trim()) return c.json({ error: "Text required" }, 400);

  const f = await getOrCreateFolder(c.env.DB, folder);
  const res = await c.env.DB.prepare(
    "INSERT INTO items (folder_id, type, text_content) VALUES (?, 'text', ?)"
  )
    .bind(f.id, text)
    .run();
  return c.json({ ok: true, id: res.meta.last_row_id, folder: f });
});

// Upload a file (and optional client-generated thumbnail). multipart/form-data.
app.post("/api/items/file", async (c) => {
  const form = await c.req.formData();
  const folderName = String(form.get("folder") ?? "").trim();
  const file = form.get("file") as unknown;
  const thumb = form.get("thumbnail") as unknown;

  if (!folderName) return c.json({ error: "Folder required" }, 400);
  if (!(file instanceof File)) return c.json({ error: "File required" }, 400);

  const limit = maxUpload(c.env);
  if (file.size > limit) {
    return c.json({ error: `File is too large. Max is ${Math.round(limit / 1024 / 1024)} MB.` }, 413);
  }

  const f = await getOrCreateFolder(c.env.DB, folderName);
  const id = crypto.randomUUID();
  const safeName = file.name || "file";
  const fileKey = `${slug(f.name)}/${id}-${safeName}`;

  await c.env.BUCKET.put(fileKey, file.stream(), {
    httpMetadata: { contentType: file.type || "application/octet-stream" },
  });

  let thumbKey: string | null = null;
  if (thumb instanceof File && thumb.size > 0) {
    thumbKey = `${slug(f.name)}/thumbs/${id}.jpg`;
    await c.env.BUCKET.put(thumbKey, thumb.stream(), {
      httpMetadata: { contentType: thumb.type || "image/jpeg" },
    });
  }

  const res = await c.env.DB.prepare(
    `INSERT INTO items (folder_id, type, file_key, thumb_key, filename, mime_type, size_bytes)
     VALUES (?, 'file', ?, ?, ?, ?, ?)`
  )
    .bind(f.id, fileKey, thumbKey, safeName, file.type || "application/octet-stream", file.size)
    .run();

  return c.json({ ok: true, id: res.meta.last_row_id, folder: f });
});

// Edit an item's name (title) and/or, for text notes, its content.
// Uses POST (not PATCH): Cloudflare's static-asset layer rejects PATCH with 405
// before it reaches the Worker, even with run_worker_first.
app.post("/api/items/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  const { title, text } = await c.req
    .json<{ title?: string; text?: string }>()
    .catch(() => ({ title: undefined, text: undefined }));

  const item = await c.env.DB.prepare("SELECT id, type FROM items WHERE id = ?")
    .bind(id)
    .first<{ id: number; type: string }>();
  if (!item) return c.json({ error: "Not found" }, 404);

  const newTitle = typeof title === "string" ? title.trim() || null : undefined;
  const newText = typeof text === "string" && item.type === "text" ? text : undefined;

  if (newTitle !== undefined && newText !== undefined) {
    await c.env.DB.prepare("UPDATE items SET title = ?, text_content = ? WHERE id = ?")
      .bind(newTitle, newText, id)
      .run();
  } else if (newTitle !== undefined) {
    await c.env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(newTitle, id).run();
  } else if (newText !== undefined) {
    await c.env.DB.prepare("UPDATE items SET text_content = ? WHERE id = ?").bind(newText, id).run();
  }
  return c.json({ ok: true });
});

// Delete an item. Default = soft delete (move to trash). ?purge=1 = permanent
// (removes the row and its R2 blobs).
app.delete("/api/items/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  const row = await c.env.DB.prepare("SELECT file_key, thumb_key FROM items WHERE id = ?")
    .bind(id)
    .first<{ file_key: string | null; thumb_key: string | null }>();
  if (!row) return c.json({ error: "Not found" }, 404);

  if (c.req.query("purge") !== undefined) {
    await deleteBlob(c.env.BUCKET, row.file_key);
    await deleteBlob(c.env.BUCKET, row.thumb_key);
    await c.env.DB.prepare("DELETE FROM items WHERE id = ?").bind(id).run();
  } else {
    await c.env.DB.prepare("UPDATE items SET deleted_at = datetime('now') WHERE id = ?").bind(id).run();
  }
  return c.json({ ok: true });
});

// Restore a trashed item.
app.post("/api/items/:id/restore", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);
  await c.env.DB.prepare("UPDATE items SET deleted_at = NULL WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// List everything currently in the trash (across all folders).
app.get("/api/trash", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT i.id, i.type, i.title, i.text_content, i.filename, i.mime_type,
            i.size_bytes, i.thumb_key, i.deleted_at, f.name AS folder_name
     FROM items i JOIN folders f ON f.id = i.folder_id
     WHERE i.deleted_at IS NOT NULL
     ORDER BY i.deleted_at DESC`
  ).all();
  return c.json({ items: results });
});

// Empty the trash: permanently delete every trashed item and its R2 blobs.
app.delete("/api/trash", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, file_key, thumb_key FROM items WHERE deleted_at IS NOT NULL"
  ).all<{ id: number; file_key: string | null; thumb_key: string | null }>();
  for (const row of results) {
    await deleteBlob(c.env.BUCKET, row.file_key);
    await deleteBlob(c.env.BUCKET, row.thumb_key);
  }
  await c.env.DB.prepare("DELETE FROM items WHERE deleted_at IS NOT NULL").run();
  return c.json({ ok: true, purged: results.length });
});

// ── serving blobs out of R2 ─────────────────────────────────────────────────

app.get("/api/files/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const row = await c.env.DB.prepare(
    "SELECT file_key, filename, mime_type FROM items WHERE id = ? AND type = 'file'"
  )
    .bind(id)
    .first<{ file_key: string; filename: string; mime_type: string }>();
  if (!row?.file_key) return c.json({ error: "Not found" }, 404);

  const obj = await c.env.BUCKET.get(row.file_key);
  if (!obj) return c.json({ error: "Not found" }, 404);

  const download = c.req.query("download") !== undefined;
  const disposition = download ? "attachment" : "inline";
  return new Response(obj.body, {
    headers: {
      "Content-Type": row.mime_type || "application/octet-stream",
      "Content-Disposition": `${disposition}; filename="${encodeURIComponent(row.filename)}"`,
      "Cache-Control": "private, max-age=3600",
    },
  });
});

app.get("/api/thumbs/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const row = await c.env.DB.prepare("SELECT thumb_key FROM items WHERE id = ?")
    .bind(id)
    .first<{ thumb_key: string | null }>();
  if (!row?.thumb_key) return c.json({ error: "Not found" }, 404);

  const obj = await c.env.BUCKET.get(row.thumb_key);
  if (!obj) return c.json({ error: "Not found" }, 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType || "image/jpeg",
      "Cache-Control": "private, max-age=86400",
    },
  });
});

// Anything that isn't an /api route: hand off to static assets. The ASSETS
// binding serves the file if it exists, or index.html (SPA fallback) if not.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
