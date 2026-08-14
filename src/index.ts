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
import { zipResponse } from "./zip";
import { contentDisposition } from "./http";
import {
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  sessionCookieHeader,
  clearSessionCookieHeader,
  SESSION_COOKIE,
} from "./auth";

// Cloudflare's rate-limit binding (its type isn't in older workers-types).
interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

type Bindings = {
  DB: D1Database;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  AUTH_PASSWORD_HASH: string;
  SESSION_SECRET: string;
  MAX_UPLOAD_BYTES: string;
  // Optional: a Cloudflare rate-limit binding that throttles login attempts.
  // Absent locally / if not configured — the code degrades gracefully.
  LOGIN_RATE_LIMIT?: RateLimiter;
};

// Trashed items older than this are purged automatically by the daily cron.
const TRASH_TTL_DAYS = 30;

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

// ── serving R2 blobs safely ──────────────────────────────────────────────────
// Uploaded files live on the *same origin* as the app, and share links are the
// one route strangers open. If we served an .html or .svg "inline", its script
// would run on our origin with the user's session. So: only a known-safe set of
// types is shown inline; everything else is forced to download.

function isInlineSafe(mime: string): boolean {
  const m = (mime || "").toLowerCase().split(";")[0].trim();
  if (m === "application/pdf" || m === "text/plain") return true;
  if (m.startsWith("audio/") || m.startsWith("video/")) return true;
  // Raster images only — NOT image/svg+xml (SVG can carry scripts).
  return /^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(m);
}

// Build a hardened Response for an R2 blob body.
function serveBlob(
  body: ReadableStream | null,
  opts: { mime: string; filename: string; download: boolean; cacheControl: string }
): Response {
  const mime = opts.mime || "application/octet-stream";
  const inline = !opts.download && isInlineSafe(mime);
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "X-Content-Type-Options": "nosniff", // don't let the browser sniff a safer type into html
    "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", opts.filename),
    "Cache-Control": opts.cacheControl,
  };
  // Anything we hand back as a download gets an extra belt: even if a browser
  // ignored the disposition, the sandbox neuters scripts/plugins.
  if (!inline) headers["Content-Security-Policy"] = "sandbox";
  return new Response(body, { headers });
}

// ── indexing text-based files for search ─────────────────────────────────────
// We can't run a PDF/Office parser without a dependency (against the project's
// minimal-deps rule), but plain-text-ish files are free: read them, stash the
// text on the row so search hits their contents too. Bounded so a giant log
// can't bloat a D1 row.

const TEXT_INDEX_MAX_BYTES = 512 * 1024;
const TEXT_INDEX_MAX_CHARS = 100_000;
const TEXT_EXTS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "log", "xml", "yaml", "yml",
  "ini", "toml", "html", "htm", "css", "js", "ts", "py", "sh", "sql",
]);

function isTextIndexable(mime: string, filename: string): boolean {
  const m = (mime || "").toLowerCase().split(";")[0].trim();
  if (m.startsWith("text/")) return true;
  if (["application/json", "application/xml", "application/csv", "application/x-yaml"].includes(m)) return true;
  const ext = (filename || "").toLowerCase().split(".").pop() || "";
  return TEXT_EXTS.has(ext);
}

// Returns the body to store in R2, plus (for small text files) searchable text.
// Reading the bytes once and handing R2 the buffer avoids consuming the stream
// twice.
async function readForIndex(
  file: File
): Promise<{ body: ReadableStream | ArrayBuffer; text: string | null }> {
  if (isTextIndexable(file.type, file.name || "") && file.size <= TEXT_INDEX_MAX_BYTES) {
    const buf = await file.arrayBuffer();
    let text: string | null = null;
    try {
      text = new TextDecoder().decode(buf).slice(0, TEXT_INDEX_MAX_CHARS);
    } catch {
      /* not decodable as text — skip indexing */
    }
    return { body: buf, text };
  }
  return { body: file.stream(), text: null };
}

// A short, URL-safe random token for share links.
function makeShareToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Has an ISO-ish "YYYY-MM-DD HH:MM:SS" (UTC) timestamp passed?
function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return false;
  return new Date(expiresAt.replace(" ", "T") + "Z").getTime() < Date.now();
}

function escapeHtml(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A minimal standalone page for a shared text note (no app assets needed).
function sharedTextPage(title: string, body: string): string {
  // Embed the raw note as a JSON string; escape "<" so it can't break out of
  // the <script> context. Rendering happens client-side via the same md.js
  // module the app uses, so there is no server-side Markdown/HTML injection.
  const data = JSON.stringify(body).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · plank-it</title>
<link rel="stylesheet" href="/vendor/highlight-theme.css">
<style>
  :root{color-scheme:light dark;--hl-fg:#1b1c24;--hl-comment:#6a737d;--hl-keyword:#d73a49;--hl-string:#032f62;--hl-number:#005cc5;--hl-title:#6f42c1;--hl-attr:#22863a}
  body{margin:0;background:#f4f5fb;color:#1b1c24;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.5}
  main{max-width:820px;margin:0 auto;padding:40px 20px 80px}
  .brand{display:inline-flex;align-items:center;gap:8px;font-weight:700;letter-spacing:-.02em;color:#6b5cf0}
  .dot{width:11px;height:11px;border-radius:50%;background:#6b5cf0}
  h1{font-size:24px;letter-spacing:-.02em;margin:18px 0 6px;word-break:break-word}
  .body{background:#fff;border:1px solid #e3e5ef;border-radius:14px;padding:20px 24px;box-shadow:0 14px 38px rgba(35,35,70,.08);word-break:break-word}
  .body p{margin:.5em 0;white-space:pre-wrap}.body pre{background:rgba(127,127,127,.12);padding:14px 16px;border-radius:12px;overflow-x:auto}
  .body code{font-family:ui-monospace,"Cascadia Code",Menlo,Consolas,monospace;font-size:.9em}
  .body pre code{font-size:.85em}.body a{color:#6b5cf0}
  footer{margin-top:24px;color:#6a6d7d;font-size:13px}
  @media (prefers-color-scheme:dark){
    body{background:#0c0c0f;color:#e9e9ee}.brand,.dot{color:#7c6cff}.dot{background:#7c6cff}footer{color:#8b8b97}
    .body{background:#15151a;border-color:#26262f;box-shadow:none}
    :root{--hl-fg:#e9e9ee;--hl-comment:#8b949e;--hl-keyword:#ff7b72;--hl-string:#a5d6ff;--hl-number:#79c0ff;--hl-title:#d2a8ff;--hl-attr:#7ee787}
  }
</style></head><body><main>
<div class="brand"><span class="dot"></span>plank-it</div>
<h1>${escapeHtml(title)}</h1>
<div class="body" id="body"></div>
<footer>Shared via plank-it</footer>
</main>
<script id="raw" type="application/json">${data}</script>
<script src="/vendor/highlight.min.js"></script>
<script type="module">
  import { renderMarkdown } from "/md.js";
  const raw = JSON.parse(document.getElementById("raw").textContent);
  const target = document.getElementById("body");
  target.appendChild(renderMarkdown(raw));
  if (window.hljs) target.querySelectorAll("pre code").forEach((b) => { try { window.hljs.highlightElement(b); } catch {} });
</script>
</body></html>`;
}

// ── auth middleware: everything under /api needs a valid session ─────────────
// ...except the login check itself and the "am I logged in?" probe.

const PUBLIC_PATHS = new Set(["/api/login", "/api/me"]);

app.use("/api/*", async (c, next) => {
  if (PUBLIC_PATHS.has(c.req.path)) return next();

  const token = getCookie(c, SESSION_COOKIE);
  if (!token || !(await verifySessionToken(c.env.SESSION_SECRET, token, now()))) {
    // The PWA share target is special: the person just tapped "Share" in some
    // other app, so a raw 401 JSON body would strand them on a page of text
    // with no way forward. Bounce them to the app instead, which shows the
    // login screen and (via ?share=login) explains what happened.
    if (c.req.method === "POST" && c.req.path === "/api/share-target") {
      return c.redirect("/?share=login", 303);
    }
    return c.json({ error: "Not authenticated" }, 401);
  }
  return next();
});

// ── auth routes ──────────────────────────────────────────────────────────────

app.post("/api/login", async (c) => {
  // Throttle brute-force guessing (per client IP), if the binding is configured.
  if (c.env.LOGIN_RATE_LIMIT) {
    const ip = c.req.header("cf-connecting-ip") || "unknown";
    const { success } = await c.env.LOGIN_RATE_LIMIT.limit({ key: ip });
    if (!success) {
      c.header("Cache-Control", "no-store");
      return c.json({ error: "Too many attempts. Wait a minute and try again." }, 429);
    }
  }

  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: undefined }));
  if (!password || typeof password !== "string") {
    return c.json({ error: "Password required" }, 400);
  }
  const ok = await verifyPassword(password, c.env.AUTH_PASSWORD_HASH);
  if (!ok) return c.json({ error: "Incorrect password" }, 401);

  const token = await createSessionToken(c.env.SESSION_SECRET, now());
  c.header("Set-Cookie", sessionCookieHeader(token));
  c.header("Cache-Control", "no-store");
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
  c.header("Cache-Control", "no-store");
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
          OR i.filename LIKE ?1 ESCAPE '\\'
          OR i.content_text LIKE ?1 ESCAPE '\\' )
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

  // Paginated: load a page at a time so big folders stay light. We fetch one
  // extra row to know whether there's more without a second COUNT query.
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 60, 1), 200);
  const offset = Math.max(Number(c.req.query("offset")) || 0, 0);

  const { results } = await c.env.DB.prepare(
    `SELECT id, type, title, text_content, filename, mime_type, size_bytes, thumb_key, created_at
     FROM items WHERE folder_id = ? AND deleted_at IS NULL
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  )
    .bind(id, limit + 1, offset)
    .all();

  const hasMore = results.length > limit;
  const items = hasMore ? results.slice(0, limit) : results;
  return c.json({ folder, items, offset, limit, hasMore });
});

// Download every file in a folder as a single .zip (streamed from R2).
app.get("/api/folders/:id/download", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  const folder = await c.env.DB.prepare("SELECT name FROM folders WHERE id = ?")
    .bind(id)
    .first<{ name: string }>();
  if (!folder) return c.json({ error: "Folder not found" }, 404);

  const { results } = await c.env.DB.prepare(
    "SELECT file_key, filename FROM items WHERE folder_id = ? AND type = 'file' AND deleted_at IS NULL ORDER BY created_at, id"
  )
    .bind(id)
    .all<{ file_key: string; filename: string }>();
  if (!results.length) return c.json({ error: "No files in this folder" }, 404);

  // Make filenames unique inside the zip (append " (2)", " (3)", …).
  const used = new Set<string>();
  const entries = results.map((r) => {
    let name = r.filename || "file";
    if (used.has(name)) {
      const dot = name.lastIndexOf(".");
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      let i = 2;
      while (used.has(`${base} (${i})${ext}`)) i++;
      name = `${base} (${i})${ext}`;
    }
    used.add(name);
    return { name, key: r.file_key };
  });

  return zipResponse(c.env.BUCKET, entries, folder.name);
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

// PWA share-target: the phone's "Share → plank-it" lands here. Stows shared
// text/links/files into an "Inbox" folder, then bounces back to the app.
app.post("/api/share-target", async (c) => {
  const form = await c.req.formData();
  const f = await getOrCreateFolder(c.env.DB, "Inbox");

  const title = String(form.get("title") ?? "").trim();
  const text = String(form.get("text") ?? "").trim();
  const url = String(form.get("url") ?? "").trim();
  const combined = [title, text, url].filter(Boolean).join("\n");
  let saved = 0;
  let skipped = 0;
  if (combined) {
    await c.env.DB.prepare("INSERT INTO items (folder_id, type, text_content) VALUES (?, 'text', ?)")
      .bind(f.id, combined)
      .run();
    saved++;
  }

  for (const entry of form.getAll("files") as unknown[]) {
    if (!(entry instanceof File) || entry.size === 0) continue;
    // Too big to store. Previously this was a silent `continue` followed by a
    // "success" redirect, so the file just vanished — count it instead and
    // tell the user on the way back.
    if (entry.size > maxUpload(c.env)) {
      skipped++;
      continue;
    }
    const fileId = crypto.randomUUID();
    const safeName = entry.name || "shared-file";
    const fileKey = `${slug(f.name)}/${fileId}-${safeName}`;
    const { body, text } = await readForIndex(entry);
    await c.env.BUCKET.put(fileKey, body, {
      httpMetadata: { contentType: entry.type || "application/octet-stream" },
    });
    await c.env.DB.prepare(
      `INSERT INTO items (folder_id, type, file_key, filename, mime_type, size_bytes, content_text)
       VALUES (?, 'file', ?, ?, ?, ?, ?)`
    )
      .bind(f.id, fileKey, safeName, entry.type || "application/octet-stream", entry.size, text)
      .run();
    saved++;
  }

  // Hand the outcome back to the SPA as query parameters; boot() turns them
  // into a toast and then wipes them out of the address bar.
  return c.redirect(`/?shared=${saved}&skipped=${skipped}`, 303);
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

  const { body, text } = await readForIndex(file);
  await c.env.BUCKET.put(fileKey, body, {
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
    `INSERT INTO items (folder_id, type, file_key, thumb_key, filename, mime_type, size_bytes, content_text)
     VALUES (?, 'file', ?, ?, ?, ?, ?, ?)`
  )
    .bind(f.id, fileKey, thumbKey, safeName, file.type || "application/octet-stream", file.size, text)
    .run();

  return c.json({ ok: true, id: res.meta.last_row_id, folder: f });
});

// Bulk-move items into a folder (created on the fly if needed). The blobs keep
// their existing R2 keys — like folder rename, nothing physically moves.
app.post("/api/items/move", async (c) => {
  const { ids, folder } = await c.req
    .json<{ ids?: number[]; folder?: string }>()
    .catch(() => ({ ids: undefined, folder: undefined }));
  const list = Array.isArray(ids) ? ids.filter((n) => Number.isInteger(n)) : [];
  if (!list.length) return c.json({ error: "No items selected" }, 400);
  if (!folder || !folder.trim()) return c.json({ error: "Folder required" }, 400);

  const f = await getOrCreateFolder(c.env.DB, folder);
  const placeholders = list.map(() => "?").join(",");
  await c.env.DB.prepare(`UPDATE items SET folder_id = ? WHERE id IN (${placeholders})`)
    .bind(f.id, ...list)
    .run();
  return c.json({ ok: true, folder: f, moved: list.length });
});

// Bulk soft-delete (move to trash).
app.post("/api/items/bulk-delete", async (c) => {
  const { ids } = await c.req.json<{ ids?: number[] }>().catch(() => ({ ids: undefined }));
  const list = Array.isArray(ids) ? ids.filter((n) => Number.isInteger(n)) : [];
  if (!list.length) return c.json({ error: "No items selected" }, 400);

  const placeholders = list.map(() => "?").join(",");
  await c.env.DB.prepare(
    `UPDATE items SET deleted_at = datetime('now') WHERE id IN (${placeholders})`
  )
    .bind(...list)
    .run();
  return c.json({ ok: true, count: list.length });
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

// ── share links ──────────────────────────────────────────────────────────

// Create a public share link for an item. Body: { hours } (0/absent = never).
app.post("/api/items/:id/share", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  const item = await c.env.DB.prepare("SELECT id FROM items WHERE id = ? AND deleted_at IS NULL")
    .bind(id)
    .first();
  if (!item) return c.json({ error: "Not found" }, 404);

  const { hours } = await c.req.json<{ hours?: number }>().catch(() => ({ hours: undefined }));
  const h = Number(hours);
  const token = makeShareToken();

  if (Number.isFinite(h) && h > 0) {
    await c.env.DB.prepare(
      "INSERT INTO shares (token, item_id, expires_at) VALUES (?, ?, datetime('now', ?))"
    )
      .bind(token, id, `+${Math.round(h)} hours`)
      .run();
  } else {
    await c.env.DB.prepare("INSERT INTO shares (token, item_id, expires_at) VALUES (?, ?, NULL)")
      .bind(token, id)
      .run();
  }

  const row = await c.env.DB.prepare("SELECT expires_at FROM shares WHERE token = ?")
    .bind(token)
    .first<{ expires_at: string | null }>();
  const origin = new URL(c.req.url).origin;
  return c.json({ token, url: `${origin}/s/${token}`, expires_at: row?.expires_at ?? null });
});

// List active share links for an item.
app.get("/api/items/:id/shares", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);
  const origin = new URL(c.req.url).origin;
  const { results } = await c.env.DB.prepare(
    "SELECT token, expires_at, created_at FROM shares WHERE item_id = ? ORDER BY created_at DESC"
  )
    .bind(id)
    .all<{ token: string; expires_at: string | null; created_at: string }>();
  const shares = results.map((s) => ({ ...s, url: `${origin}/s/${s.token}` }));
  return c.json({ shares });
});

// Revoke a share link.
app.delete("/api/shares/:token", async (c) => {
  await c.env.DB.prepare("DELETE FROM shares WHERE token = ?").bind(c.req.param("token")).run();
  return c.json({ ok: true });
});

// ── serving blobs out of R2 ─────────────────────────────────────────────────

app.get("/api/files/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);
  const row = await c.env.DB.prepare(
    "SELECT file_key, filename, mime_type FROM items WHERE id = ? AND type = 'file'"
  )
    .bind(id)
    .first<{ file_key: string; filename: string; mime_type: string }>();
  if (!row?.file_key) return c.json({ error: "Not found" }, 404);

  const obj = await c.env.BUCKET.get(row.file_key);
  if (!obj) return c.json({ error: "Not found" }, 404);

  return serveBlob(obj.body, {
    mime: row.mime_type,
    filename: row.filename,
    download: c.req.query("download") !== undefined,
    cacheControl: "private, max-age=3600",
  });
});

app.get("/api/thumbs/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);
  const row = await c.env.DB.prepare("SELECT thumb_key FROM items WHERE id = ?")
    .bind(id)
    .first<{ thumb_key: string | null }>();
  if (!row?.thumb_key) return c.json({ error: "Not found" }, 404);

  const obj = await c.env.BUCKET.get(row.thumb_key);
  if (!obj) return c.json({ error: "Not found" }, 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType || "image/jpeg",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=86400",
    },
  });
});

// Public share endpoint — NOT under /api, so no login required.
app.get("/s/:token", async (c) => {
  const token = c.req.param("token");
  const share = await c.env.DB.prepare("SELECT item_id, expires_at FROM shares WHERE token = ?")
    .bind(token)
    .first<{ item_id: number; expires_at: string | null }>();
  if (!share) return c.text("This link is invalid or has been revoked.", 404);
  if (isExpired(share.expires_at)) return c.text("This link has expired.", 410);

  const item = await c.env.DB.prepare(
    "SELECT type, title, text_content, file_key, filename, mime_type FROM items WHERE id = ? AND deleted_at IS NULL"
  )
    .bind(share.item_id)
    .first<{
      type: string;
      title: string | null;
      text_content: string | null;
      file_key: string | null;
      filename: string | null;
      mime_type: string | null;
    }>();
  if (!item) return c.text("The shared item no longer exists.", 404);

  if (item.type === "text") {
    return c.html(sharedTextPage(item.title || "Shared note", item.text_content || ""));
  }

  const obj = item.file_key ? await c.env.BUCKET.get(item.file_key) : null;
  if (!obj) return c.text("File not found.", 404);
  return serveBlob(obj.body, {
    mime: item.mime_type || "application/octet-stream",
    filename: item.filename || "file",
    download: c.req.query("download") !== undefined,
    cacheControl: "private, max-age=300",
  });
});

// Anything that isn't an /api route: hand off to static assets. The ASSETS
// binding serves the file if it exists, or index.html (SPA fallback) if not.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

// ── last-resort error handler ────────────────────────────────────────────────
// Without this, an unexpected exception falls through to Hono's default: a
// plain-text 500. The frontend's api() helper only understands JSON, so it
// would show a useless "Request failed (500)". Here we log the real error
// (visible in `wrangler tail` / the Cloudflare dashboard, since observability
// is on) and hand the browser a JSON body it can actually read. We don't leak
// the error message itself — it could contain internals.
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "Internal error" }, 500);
});

// ── scheduled cleanup (daily cron) ───────────────────────────────────────────
// Housekeeping so old rows/blobs don't pile up:
//   • expired share links are dropped
//   • items sitting in the trash for > TRASH_TTL_DAYS are purged (rows + blobs)
async function runCleanup(env: Bindings): Promise<{ shares: number; items: number }> {
  const expiredShares = await env.DB.prepare(
    "DELETE FROM shares WHERE expires_at IS NOT NULL AND expires_at < datetime('now')"
  ).run();

  const { results } = await env.DB.prepare(
    `SELECT id, file_key, thumb_key FROM items
     WHERE deleted_at IS NOT NULL AND deleted_at < datetime('now', ?)`
  )
    .bind(`-${TRASH_TTL_DAYS} days`)
    .all<{ id: number; file_key: string | null; thumb_key: string | null }>();

  for (const row of results) {
    await deleteBlob(env.BUCKET, row.file_key);
    await deleteBlob(env.BUCKET, row.thumb_key);
    await env.DB.prepare("DELETE FROM items WHERE id = ?").bind(row.id).run();
  }

  return { shares: expiredShares.meta.changes ?? 0, items: results.length };
}

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(runCleanup(env));
  },
};
