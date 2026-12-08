// index.ts — the whole plankit backend.
//
// A single Cloudflare Worker running Hono (a tiny router). It does three things:
//   1. Auth: a single-password login that sets a signed session cookie.
//   2. Folders + items: a small JSON API backed by D1 (the index) and R2 (blobs).
//   3. Serving files/thumbnails back out of R2.
// The Worker sees every request first (wrangler.jsonc -> run_worker_first): it
// handles /api/* and /s/* itself and hands everything else to the static files.
//
// Sign-in is Cloudflare Access (Google). Access sits in front of the whole site
// except /s/* (public share links); the Worker re-checks Access's signed token on
// every /api request — see src/access.ts.

import { Hono } from "hono";
import { zipResponse } from "./zip";
import { contentDisposition } from "./http";
import { identify, type AccessEnv } from "./access";

type Bindings = AccessEnv & {
  DB: D1Database;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  MAX_UPLOAD_BYTES: string;
};

// Trashed items older than this are purged automatically by the daily cron.
const TRASH_TTL_DAYS = 30;

const app = new Hono<{ Bindings: Bindings }>();

// ── helpers ──────────────────────────────────────────────────────────────────

function maxUpload(env: Bindings): number {
  const n = parseInt(env.MAX_UPLOAD_BYTES ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 25 * 1024 * 1024;
}

/**
 * Look up a folder by name, creating it on the fly if it doesn't exist.
 * Matching ignores upper/lower case, so dropping something into "inbox" lands
 * in your existing "Inbox" instead of quietly starting a second folder.
 */
async function getOrCreateFolder(db: D1Database, name: string): Promise<{ id: number; name: string }> {
  const clean = name.trim();
  if (!clean) throw new Error("Folder name cannot be empty");

  const find = () =>
    db
      .prepare("SELECT id, name FROM folders WHERE name = ? COLLATE NOCASE ORDER BY id LIMIT 1")
      .bind(clean)
      .first<{ id: number; name: string }>();
  const existing = await find();
  if (existing) return existing;

  await db.prepare("INSERT OR IGNORE INTO folders (name) VALUES (?)").bind(clean).run();
  const row = await find();
  if (!row) throw new Error("Failed to create folder");
  return row;
}

/**
 * Best-effort delete of many R2 objects; never throws.
 *
 * R2 deletes up to 1000 keys in one call. Deleting them one at a time used to
 * cost one "subrequest" each, and a Worker invocation only gets a limited
 * number of those, so emptying a big folder could stop half-way.
 *
 * Callers delete the database rows *first* and the blobs after. If a blob
 * delete then fails, the worst case is an invisible orphan file in storage,
 * never an item in the app whose file has vanished.
 */
async function deleteBlobs(
  bucket: R2Bucket,
  rows: { file_key?: string | null; thumb_key?: string | null }[]
): Promise<void> {
  const keys = rows.flatMap((r) => [r.file_key, r.thumb_key]).filter((k): k is string => !!k);
  for (let i = 0; i < keys.length; i += 1000) {
    try {
      await bucket.delete(keys.slice(i, i + 1000));
    } catch (err) {
      console.error("R2 delete failed", err);
    }
  }
}

type BlobKeys = { file_key: string | null; thumb_key: string | null };

// The columns the frontend needs to draw an item card.
const ITEM_COLUMNS =
  "id, type, title, text_content, filename, mime_type, size_bytes, thumb_key, created_at, folder_id";

async function itemById(db: D1Database, id: number) {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE id = ?`).bind(id).first();
}

/**
 * Read a list of item ids from a request body. D1 allows at most 100 bound
 * parameters per query, so instead of "id IN (?, ?, ...)" the ids travel as a
 * single JSON string and SQLite unpacks them with json_each().
 */
function idList(ids: unknown): number[] {
  return Array.isArray(ids) ? ids.filter((n): n is number => Number.isInteger(n)) : [];
}
const IDS_IN_JSON = "id IN (SELECT value FROM json_each(?))";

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

// Fetch an R2 blob and build a hardened Response for it.
//
// Supports HTTP "Range" requests: the browser can ask for just bytes 1000-1999
// of a file. iPhone Safari won't play a video at all without this, and it's
// what makes seeking in audio/video work. We also send Content-Length so
// downloads can show a progress bar and time remaining.
async function serveBlob(
  bucket: R2Bucket,
  req: Request,
  opts: { key: string; size: number | null; mime: string; filename: string; download: boolean; cacheControl: string }
): Promise<Response> {
  // We need the file's total size to make sense of a range. The database
  // records it at upload; fall back to asking R2 if it's somehow missing.
  let total = opts.size;
  if (total == null) {
    const head = await bucket.head(opts.key);
    if (!head) return Response.json({ error: "Not found" }, { status: 404 });
    total = head.size;
  }

  const span = parseRange(req.headers.get("range"), total);
  if (span === "unsatisfiable") {
    return new Response("Requested range not satisfiable", {
      status: 416,
      headers: { "Content-Range": `bytes */${total}` },
    });
  }

  const obj = await bucket.get(
    opts.key,
    span ? { range: { offset: span.start, length: span.end - span.start + 1 } } : undefined
  );
  if (!obj) return Response.json({ error: "Not found" }, { status: 404 });

  const mime = opts.mime || "application/octet-stream";
  const inline = !opts.download && isInlineSafe(mime);
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "X-Content-Type-Options": "nosniff", // don't let the browser sniff a safer type into html
    "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", opts.filename),
    "Cache-Control": opts.cacheControl,
    "Accept-Ranges": "bytes",
    ETag: obj.httpEtag,
  };
  // Anything we hand back as a download gets an extra belt: even if a browser
  // ignored the disposition, the sandbox neuters scripts/plugins.
  if (!inline) headers["Content-Security-Policy"] = "sandbox";

  if (span) {
    headers["Content-Range"] = `bytes ${span.start}-${span.end}/${total}`;
    headers["Content-Length"] = String(span.end - span.start + 1);
    return new Response(obj.body, { status: 206, headers });
  }
  headers["Content-Length"] = String(obj.size);
  return new Response(obj.body, { headers });
}

/**
 * Read a "Range: bytes=…" header. Handles the three single-range forms
 * browsers send: "bytes=2-5", "bytes=15-" (to the end) and "bytes=-3" (the
 * last 3 bytes). Returns null for "no usable range" (we then send the whole
 * file, which the HTTP spec allows), or "unsatisfiable" for a range that lies
 * entirely outside the file.
 */
export function parseRange(
  header: string | null,
  total: number
): { start: number; end: number } | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null; // malformed or multi-range
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0 || total === 0) return "unsatisfiable";
    return { start: Math.max(total - n, 0), end: total - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1);
  if (start >= total) return "unsatisfiable";
  if (end < start) return null;
  return { start, end };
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

const MAX_SHARE_HOURS = 24 * 365;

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
<link rel="stylesheet" href="/s/_/hljs.css">
<style>
  :root{color-scheme:light dark;--hl-fg:#1f1b15;--hl-comment:#7a7263;--hl-keyword:#b0402a;--hl-string:#4d6b1f;--hl-number:#855a0c;--hl-title:#2d5d7b;--hl-attr:#8a3b6e}
  body{margin:0;background:#e8e6e1;color:#1f1b15;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.55}
  main{max-width:820px;margin:0 auto;padding:40px 20px 80px}
  .brand{display:inline-flex;align-items:center;gap:9px;font-weight:800;letter-spacing:-.01em;color:#1f1b15}
  .mark{color:#c9952f}
  h1{font-size:24px;letter-spacing:-.02em;margin:18px 0 6px;word-break:break-word}
  .body{background:#fbfaf7;border:1px solid #d6d0c4;border-radius:12px;padding:20px 24px;box-shadow:0 14px 34px rgba(60,48,30,.12);word-break:break-word}
  .body p{margin:.5em 0;white-space:pre-wrap}.body pre{background:rgba(127,127,127,.12);padding:14px 16px;border-radius:12px;overflow-x:auto}
  .body code{font-family:ui-monospace,"Cascadia Code",Menlo,Consolas,monospace;font-size:.9em}
  .body pre code{font-size:.85em}.body a{color:#855a0c}
  footer{margin-top:24px;color:#6b6457;font-size:13px}
  @media (prefers-color-scheme:dark){
    body{background:#16130e;color:#efe7d6}.brand{color:#efe7d6}.mark{color:#d6a344}footer{color:#a69c89}
    .body{background:#201c16;border-color:#3a3328;box-shadow:none}.body a{color:#e2b45c}
    :root{--hl-fg:#efe7d6;--hl-comment:#8f8675;--hl-keyword:#f08a6c;--hl-string:#b5cf8a;--hl-number:#e2b45c;--hl-title:#9fc3d9;--hl-attr:#d9a8c8}
  }
</style></head><body><main>
<div class="brand"><svg class="mark" viewBox="0 0 28 20" width="26" height="19" aria-hidden="true"><rect x="1" y="1" width="26" height="18" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><rect x="5" y="5" width="18" height="6" rx="1" fill="currentColor"/><rect x="10" y="14" width="8" height="2.2" rx="1.1" fill="currentColor"/></svg>plank-it</div>
<h1>${escapeHtml(title)}</h1>
<div class="body" id="body"></div>
<footer>Shared via plank-it</footer>
</main>
<script id="raw" type="application/json">${data}</script>
<script src="/s/_/hljs.js"></script>
<script type="module">
  import { renderMarkdown } from "/s/_/md.js";
  const raw = JSON.parse(document.getElementById("raw").textContent);
  const target = document.getElementById("body");
  target.appendChild(renderMarkdown(raw));
  if (window.hljs) target.querySelectorAll("pre code").forEach((b) => { try { window.hljs.highlightElement(b); } catch {} });
</script>
</body></html>`;
}

// ── auth middleware: every /api route needs a valid Cloudflare Access token ──

app.use("/api/*", async (c, next) => {
  const email = await identify(c.env, c.req.raw);
  if (!email) {
    // The PWA share target is special: the person just tapped "Share" in some
    // other app, so a raw 401 JSON body would strand them on a page of text
    // with no way forward. Bounce them to the app instead, which (via
    // ?share=login) explains what happened.
    if (c.req.method === "POST" && c.req.path === "/api/share-target") {
      return c.redirect("/?share=login", 303);
    }
    return c.json({ error: "Not authenticated" }, 401);
  }
  return next();
});

// Lightweight probe used by the frontend on load. Reaching it at all means
// Access let us in; it also confirms the Worker accepted the token.
app.get("/api/me", (c) => {
  c.header("Cache-Control", "no-store");
  // maxUploadBytes lets the browser refuse an oversized file *before*
  // spending your mobile data uploading it.
  return c.json({ authenticated: true, maxUploadBytes: maxUpload(c.env) });
});

// ── folders ──────────────────────────────────────────────────────────────────

// Each folder also carries `previews`: the ids of its three newest pictures
// that have a thumbnail, so the home screen can show what's inside. One extra
// query for all folders together (a "window function" numbers each folder's
// pictures newest-first and keeps numbers 1–3), sent in the same round trip.
const PREVIEWS_PER_FOLDER = 3;

app.get("/api/folders", async (c) => {
  const [folders, previews] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT f.id, f.name, f.created_at,
              COUNT(i.id) AS item_count,
              MAX(i.created_at) AS last_item_at
       FROM folders f
       LEFT JOIN items i ON i.folder_id = f.id AND i.deleted_at IS NULL
       GROUP BY f.id
       ORDER BY COALESCE(MAX(i.created_at), f.created_at) DESC`
    ),
    c.env.DB.prepare(
      `SELECT folder_id, id FROM (
         SELECT folder_id, id,
                ROW_NUMBER() OVER (PARTITION BY folder_id ORDER BY created_at DESC, id DESC) AS n
         FROM items
         WHERE deleted_at IS NULL AND thumb_key IS NOT NULL AND mime_type LIKE 'image/%'
       )
       WHERE n <= ?
       ORDER BY folder_id, n`
    ).bind(PREVIEWS_PER_FOLDER),
  ]);
  const byFolder = new Map<number, number[]>();
  for (const r of previews.results as { folder_id: number; id: number }[]) {
    const list = byFolder.get(r.folder_id) ?? [];
    list.push(r.id);
    byFolder.set(r.folder_id, list);
  }
  const results = (folders.results as { id: number }[]).map((f) => ({
    ...f,
    previews: byFolder.get(f.id) ?? [],
  }));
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

  const dupe = await c.env.DB.prepare("SELECT id FROM folders WHERE name = ? COLLATE NOCASE AND id <> ?")
    .bind(clean, id)
    .first();
  if (dupe) return c.json({ error: "A folder with that name already exists" }, 409);

  await c.env.DB.prepare("UPDATE folders SET name = ? WHERE id = ?").bind(clean, id).run();
  return c.json({ ok: true, name: clean });
});

app.delete("/api/folders/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  // Drop the rows (one atomic batch), then clean up their R2 blobs.
  const [removed] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM items WHERE folder_id = ? RETURNING file_key, thumb_key").bind(id),
    c.env.DB.prepare("DELETE FROM folders WHERE id = ?").bind(id),
  ]);
  await deleteBlobs(c.env.BUCKET, removed.results as BlobKeys[]);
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
  const id = res.meta.last_row_id;
  return c.json({ ok: true, id, folder: f, item: await itemById(c.env.DB, id) });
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
    // Always image/jpeg, whatever the browser claimed: thumbnails come from a
    // canvas as JPEGs, and a client-chosen type (say text/html) would be
    // served back from our own origin.
    await c.env.BUCKET.put(thumbKey, thumb.stream(), {
      httpMetadata: { contentType: "image/jpeg" },
    });
  }

  const res = await c.env.DB.prepare(
    `INSERT INTO items (folder_id, type, file_key, thumb_key, filename, mime_type, size_bytes, content_text)
     VALUES (?, 'file', ?, ?, ?, ?, ?, ?)`
  )
    .bind(f.id, fileKey, thumbKey, safeName, file.type || "application/octet-stream", file.size, text)
    .run();

  const itemId = res.meta.last_row_id;
  return c.json({ ok: true, id: itemId, folder: f, item: await itemById(c.env.DB, itemId) });
});

// Bulk-move items into a folder (created on the fly if needed). The blobs keep
// their existing R2 keys — like folder rename, nothing physically moves.
app.post("/api/items/move", async (c) => {
  const { ids, folder } = await c.req
    .json<{ ids?: number[]; folder?: string }>()
    .catch(() => ({ ids: undefined, folder: undefined }));
  const list = idList(ids);
  if (!list.length) return c.json({ error: "No items selected" }, 400);
  if (!folder || !folder.trim()) return c.json({ error: "Folder required" }, 400);

  const f = await getOrCreateFolder(c.env.DB, folder);
  await c.env.DB.prepare(`UPDATE items SET folder_id = ? WHERE ${IDS_IN_JSON}`)
    .bind(f.id, JSON.stringify(list))
    .run();
  return c.json({ ok: true, folder: f, moved: list.length });
});

// Bulk soft-delete (move to trash).
app.post("/api/items/bulk-delete", async (c) => {
  const { ids } = await c.req.json<{ ids?: number[] }>().catch(() => ({ ids: undefined }));
  const list = idList(ids);
  if (!list.length) return c.json({ error: "No items selected" }, 400);

  await c.env.DB.prepare(`UPDATE items SET deleted_at = datetime('now') WHERE ${IDS_IN_JSON}`)
    .bind(JSON.stringify(list))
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
  return c.json({ ok: true, item: await itemById(c.env.DB, id) });
});

// Delete an item. Default = soft delete (move to trash). ?purge=1 = permanent
// (removes the row and its R2 blobs).
app.delete("/api/items/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);

  const row = await c.env.DB.prepare("SELECT id FROM items WHERE id = ?").bind(id).first();
  if (!row) return c.json({ error: "Not found" }, 404);

  if (c.req.query("purge") !== undefined) {
    const removed = await c.env.DB.prepare("DELETE FROM items WHERE id = ? RETURNING file_key, thumb_key")
      .bind(id)
      .all<BlobKeys>();
    await deleteBlobs(c.env.BUCKET, removed.results);
  } else {
    await c.env.DB.prepare("UPDATE items SET deleted_at = datetime('now') WHERE id = ?").bind(id).run();
  }
  return c.json({ ok: true });
});

// Attach a thumbnail to an existing image item. Images that arrive through the
// phone's share sheet can't get one at upload time (the Worker doesn't resize
// images), so the browser makes one the first time it shows such an image and
// sends it here. Multipart field: `thumbnail`.
const MAX_THUMB_BYTES = 1024 * 1024;
app.post("/api/items/:id/thumb", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Bad id" }, 400);
  const item = await c.env.DB.prepare("SELECT type, mime_type, thumb_key FROM items WHERE id = ?")
    .bind(id)
    .first<{ type: string; mime_type: string | null; thumb_key: string | null }>();
  if (!item) return c.json({ error: "Not found" }, 404);
  if (item.type !== "file" || !(item.mime_type || "").startsWith("image/")) {
    return c.json({ error: "Only images have thumbnails" }, 400);
  }

  const form = await c.req.formData();
  const thumb = form.get("thumbnail") as unknown;
  if (!(thumb instanceof File) || thumb.size === 0) return c.json({ error: "Thumbnail required" }, 400);
  if (thumb.size > MAX_THUMB_BYTES) return c.json({ error: "Thumbnail too large" }, 413);

  const thumbKey = `thumbs/${id}-${crypto.randomUUID()}.jpg`;
  await c.env.BUCKET.put(thumbKey, thumb.stream(), { httpMetadata: { contentType: "image/jpeg" } });
  await c.env.DB.prepare("UPDATE items SET thumb_key = ? WHERE id = ?").bind(thumbKey, id).run();
  if (item.thumb_key) await deleteBlobs(c.env.BUCKET, [{ thumb_key: item.thumb_key }]);
  return c.json({ ok: true, thumb_key: thumbKey });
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
  // RETURNING hands back exactly the rows that were deleted, so we remove the
  // blobs of those rows and no others.
  const { results } = await c.env.DB.prepare(
    "DELETE FROM items WHERE deleted_at IS NOT NULL RETURNING file_key, thumb_key"
  ).all<BlobKeys>();
  await deleteBlobs(c.env.BUCKET, results);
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
  // 0 / absent = never expires. Otherwise 1 hour to 1 year: an absurdly large
  // number used to overflow SQLite's date maths into NULL, i.e. "never".
  const h = Math.min(Math.max(Math.round(Number(hours)), 1), MAX_SHARE_HOURS);
  const token = makeShareToken();

  if (Number.isFinite(Number(hours)) && Number(hours) > 0) {
    await c.env.DB.prepare(
      "INSERT INTO shares (token, item_id, expires_at) VALUES (?, ?, datetime('now', ?))"
    )
      .bind(token, id, `+${h} hours`)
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
    "SELECT file_key, filename, mime_type, size_bytes FROM items WHERE id = ? AND type = 'file'"
  )
    .bind(id)
    .first<{ file_key: string; filename: string; mime_type: string; size_bytes: number | null }>();
  if (!row?.file_key) return c.json({ error: "Not found" }, 404);

  return serveBlob(c.env.BUCKET, c.req.raw, {
    key: row.file_key,
    size: row.size_bytes,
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
      "Content-Type": "image/jpeg", // never a stored, client-supplied type
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=86400",
    },
  });
});

// The few static files the public share page needs. Cloudflare Access only
// lets strangers reach /s/*, so the page can't load /md.js etc. directly;
// these aliases serve exactly those files (and nothing else) under /s/_/.
const SHARE_ASSETS: Record<string, string> = {
  "md.js": "/md.js",
  "hljs.js": "/vendor/highlight.min.js",
  "hljs.css": "/vendor/highlight-theme.css",
};
app.get("/s/_/:file", (c) => {
  const path = SHARE_ASSETS[c.req.param("file")];
  if (!path) return c.text("Not found", 404);
  return c.env.ASSETS.fetch(new Request(new URL(path, c.req.url)));
});

// Public share endpoint — NOT under /api, so no sign-in required. (Cloudflare
// Access has a matching "bypass" rule for /s/*.)
app.get("/s/:token", async (c) => {
  const token = c.req.param("token");
  const share = await c.env.DB.prepare("SELECT item_id, expires_at FROM shares WHERE token = ?")
    .bind(token)
    .first<{ item_id: number; expires_at: string | null }>();
  if (!share) return c.text("This link is invalid or has been revoked.", 404);
  if (isExpired(share.expires_at)) return c.text("This link has expired.", 410);

  const item = await c.env.DB.prepare(
    "SELECT type, title, text_content, file_key, filename, mime_type, size_bytes FROM items WHERE id = ? AND deleted_at IS NULL"
  )
    .bind(share.item_id)
    .first<{
      type: string;
      title: string | null;
      text_content: string | null;
      file_key: string | null;
      filename: string | null;
      mime_type: string | null;
      size_bytes: number | null;
    }>();
  if (!item) return c.text("The shared item no longer exists.", 404);

  if (item.type === "text") {
    return c.html(sharedTextPage(item.title || "Shared note", item.text_content || ""));
  }

  if (!item.file_key) return c.text("File not found.", 404);
  const res = await serveBlob(c.env.BUCKET, c.req.raw, {
    key: item.file_key,
    size: item.size_bytes,
    mime: item.mime_type || "application/octet-stream",
    filename: item.filename || "file",
    download: c.req.query("download") !== undefined,
    cacheControl: "private, max-age=300",
  });
  return res.status === 404 ? c.text("File not found.", 404) : res;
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
    `DELETE FROM items
     WHERE deleted_at IS NOT NULL AND deleted_at < datetime('now', ?)
     RETURNING file_key, thumb_key`
  )
    .bind(`-${TRASH_TTL_DAYS} days`)
    .all<BlobKeys>();
  await deleteBlobs(env.BUCKET, results);

  return { shares: expiredShares.meta.changes ?? 0, items: results.length };
}

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(runCleanup(env));
  },
};
