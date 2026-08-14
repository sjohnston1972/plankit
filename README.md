# plank-it

A personal **drop box for anything** — stow text, images and files into folders and
pull them back from any computer (or phone) in the world. Single user (just you),
hosted entirely on Cloudflare.

> **plank** — Scots, verb: *to hide or stow something away in a safe, secret place.*
> “I've planked the keys in the drawer.”

- **Live:** https://plankit.clydeford.net
- **Repo:** https://github.com/sjohnston1972/plankit

> The app is branded **plank-it** in the interface; the project, Worker, repo and
> storage keys all use `plankit` internally.

---

## What it does

- **Folders** — created on the fly: drop content into a folder name that doesn't exist
  and it's made for you. Rename or delete them anytime.
- **Text notes** — paste or type anything. Each note can be **named**, **edited**, and
  **collapsed**, and renders as **Markdown** (headings, lists, links, quotes) with
  **syntax-highlighted** fenced code blocks. Editing shows the raw source; plain notes
  (keys, snippets) just render as clean text.
- **Files** — drag-and-drop anywhere, paste an image from the clipboard, or upload.
  Image **thumbnails are generated in your browser** before upload. Click an image to open
  a **gallery lightbox** — arrow (or swipe) through every image in the folder. **PDFs,
  audio, and video preview inline**; other files download. Big folders **load a page at a
  time** as you scroll.
- **Bulk actions** — tap **Select** in a folder to pick several items, then **move** them
  to another folder or send them to **Trash** in one go.
- **Search** — one box searches note names, note text, filenames, and the **contents of
  text-based files** (`.txt`, `.md`, `.csv`, `.json`, `.log`, …) across every folder.
- **Share links** — create a **private, expiring, revocable** link to any item that
  anyone can open *without logging in* (text → a clean read-only page, files → streamed).
  Uploaded files are always served with hardening (`nosniff`, sandbox, and download-only
  for risky types like HTML/SVG) so a stored file can never run scripts on the app.
- **Trash + undo** — deleting moves to Trash with an Undo toast; restore, delete forever,
  or empty trash. Nothing is lost to a mis-click.
- **Light / dark theme** — light by default, one-tap dark toggle, remembered per device.
- **Installable PWA** — add it to your phone's home screen; then **Share → plank-it**
  from any app drops things straight into an *Inbox* folder. Works offline (app shell).

---

## How it's built

Everything runs in **one Cloudflare Worker** — no server to manage, scales to zero.
The same Worker serves the website *and* answers the API behind it.

```
Browser ──► Cloudflare Worker (Hono) ──► D1   (folders + item index + share links)
   ▲             │                   └──► R2   (file blobs + thumbnails)
   └── static frontend (HTML/CSS/JS) served from /public via the ASSETS binding
```

| Piece | What it is | Why |
|-------|-----------|-----|
| **Worker** | The whole app (API + serving the site) | One thing to deploy, runs at the edge |
| **[Hono](https://hono.dev)** | A tiny router inside the Worker | Tidy routing, nothing heavy |
| **D1** | Cloudflare's SQL database | Folders + a lightweight *index* of every item, plus share links |
| **R2** | Cloudflare's object storage | The heavy stuff — file bytes + thumbnails |

**Why two stores?** Databases are slow and limited at holding big binary files. R2 is
purpose-built for them. So D1 keeps a tidy index row per item (folder, name, size, time,
and *where in R2* the bytes live) and R2 holds the actual blobs. Standard Cloudflare pattern.

### Request routing

`wrangler.jsonc` sets `assets.run_worker_first: true`, so **every request hits the Worker
first**. It handles `/api/*` and the public `/s/:token` share links itself, and hands
everything else to the `ASSETS` binding, which serves `/public` (falling back to
`index.html` for unknown paths so the single-page app can route itself).

> A path-scoped `run_worker_first` rule was tried first but didn't reliably route to the
> Worker in this Wrangler version, so the deterministic `true` form is used instead.

---

## Auth — just you

No signup, no users table. Login is a **single password**.

- The password is never stored — only a one-way **PBKDF2-HMAC-SHA256** hash, in a secret
  called `AUTH_PASSWORD_HASH`. (Production Workers cap PBKDF2 at **100,000 iterations**;
  going higher throws only in production, so the code uses exactly that.)
- A correct password sets a **signed, HttpOnly, Secure** cookie (HMAC with `SESSION_SECRET`).
  Every `/api/*` route except login/probe verifies it first. All crypto is the built-in
  Web Crypto API — no third-party libraries. See `src/auth.ts`.

---

## Data model (D1)

Full schema in `schema.sql`.

- **`folders`** — `id`, `name` (unique), `created_at`
- **`items`** — `id`, `folder_id`, `type` (`text` | `file`), `title`, `text_content`,
  `file_key`, `thumb_key`, `filename`, `mime_type`, `size_bytes`, `created_at`,
  `deleted_at` (NULL = live; set = in Trash)
- **`shares`** — `token` (PK), `item_id`, `expires_at` (NULL = never), `created_at`

---

## API reference

All routes are under `/api` and require the session cookie, except `POST /api/login`,
`GET /api/me`, and the public `GET /s/:token`.

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/api/login` | `{ password }` → sets session cookie |
| `POST` | `/api/logout` | clears the cookie |
| `GET`  | `/api/me` | `{ authenticated: bool }` |
| `GET`  | `/api/folders` | list folders with (non-trashed) item counts |
| `POST` | `/api/folders` | `{ name }` → create a folder |
| `POST` | `/api/folders/:id` | `{ name }` → rename (duplicate names rejected) |
| `DELETE` | `/api/folders/:id` | delete a folder + all its items (and R2 blobs) |
| `GET`  | `/api/folders/:id/items` | list a folder's live items (paged: `?offset=&limit=`, returns `hasMore`) |
| `GET`  | `/api/folders/:id/download` | stream all of a folder's files as one `.zip` |
| `GET`  | `/api/search?q=` | search names/text/filenames **and indexed file contents** |
| `POST` | `/api/items/text` | `{ folder, text, title? }` → add a note (folder auto-created) |
| `POST` | `/api/items/file` | multipart `folder`, `file`, optional `thumbnail` |
| `POST` | `/api/items/move` | `{ ids, folder }` → bulk-move items (folder auto-created) |
| `POST` | `/api/items/bulk-delete` | `{ ids }` → bulk move to Trash |
| `POST` | `/api/items/:id` | `{ title?, text? }` → edit a note's name/content |
| `DELETE` | `/api/items/:id` | move to Trash (`?purge` = permanent + R2 cleanup) |
| `POST` | `/api/items/:id/restore` | restore from Trash |
| `GET`  | `/api/trash` | list trashed items |
| `DELETE` | `/api/trash` | empty Trash (permanent) |
| `POST` | `/api/items/:id/share` | `{ hours }` (0 = never) → create a share link |
| `GET`  | `/api/items/:id/shares` | list an item's active links |
| `DELETE` | `/api/shares/:token` | revoke a link |
| `GET`  | `/api/files/:id` | stream a file (`?download` forces download) |
| `GET`  | `/api/thumbs/:id` | stream a thumbnail |
| `POST` | `/api/share-target` | PWA share sheet → stows shared content into *Inbox* |
| `GET`  | `/s/:token` | **public** share link (text page or streamed file) |

> Edits and folder renames use `POST` (not `PATCH`): Cloudflare's static-asset layer
> rejects `PATCH` before it reaches the Worker.

---

## Running it locally

```bash
npm install

# 1. Generate your password + secrets (writes .dev.vars, prints the password ONCE)
node scripts/setup-secrets.mjs
#    or choose your own:  node scripts/setup-secrets.mjs --password "my password"

# 2. Create the local database tables
npm run db:init

# 3. Start the dev server
npm run dev          # → http://127.0.0.1:8787
```

Local dev uses an on-disk fake D1 + R2 (nothing touches your real Cloudflare account)
and reads secrets from `.dev.vars`.

---

## Tests

```bash
npm test          # run the whole suite
npm run typecheck # check the types (app + tests)
```

**What's unusual about these tests.** They don't run in Node — they run inside
**workerd**, the exact runtime Cloudflare uses in production, via
`@cloudflare/vitest-pool-workers`. The `DB` and `BUCKET` the tests use are real D1
and R2 (locally simulated), not hand-written stand-ins.

> **Why that matters.** The usual way to test code that talks to a database is to
> replace the database with a fake. But then you're testing your fake, and a typo in
> the real SQL sails straight through. Here the SQL genuinely runs, the files really
> land in a bucket, and `schema.sql` — the same file production uses — is what
> creates the tables. If a query breaks, the test breaks.
>
> None of it needs a Cloudflare account, an API token, or a network connection, and
> it can't touch the live database or bucket.

What's covered:

| File | What it checks |
|---|---|
| `test/auth.test.ts` | Password hashing and the signed session cookie — wrong passwords, tampered signatures, expiry |
| `test/http.test.ts` | Download filename headers, including header-injection attempts |
| `test/zip.test.ts` | The hand-rolled ZIP writer — archives are parsed back and CRCs verified |
| `test/api.test.ts` | The API end to end: login, the item lifecycle, uploads, share links, the PWA share target |
| `test/md.test.ts` | The Markdown parser (and that raw HTML in a note stays inert) |

`test/setup.ts` applies `schema.sql` to the test database before each test file, and
`vitest.config.mts` declares the test bindings — deliberately *not* read from
`wrangler.jsonc`, which points at the real database and custom domain.

CI (`.github/workflows/ci.yml`) runs typecheck + tests on every push and pull request.

---

## Deploying to production (first time)

```bash
# 1. Create the database, then paste the printed database_id into wrangler.jsonc
npx wrangler d1 create plankit

# 2. Create the storage bucket
npx wrangler r2 bucket create plankit-files

# 3. Create the tables in the real database
npm run db:init:remote

# 4. Push your secrets up (values from .dev.vars)
npx wrangler secret put AUTH_PASSWORD_HASH
npx wrangler secret put SESSION_SECRET

# 5. Deploy
npm run deploy
```

The custom domain `plankit.clydeford.net` is wired up via the `routes` entry in
`wrangler.jsonc` (the zone must be on your Cloudflare account). Re-deploying later is just
`npm run deploy`.

### Database migrations

The live schema was extended after launch with `title`, `deleted_at`, the `shares`
table, and `content_text` (searchable text of small text-based files). Fresh installs get
everything from `schema.sql`; an existing database is migrated with one-off
`ALTER TABLE` / `CREATE TABLE` commands via
`npx wrangler d1 execute plankit --remote --command "…"`.

To pick up file-content search on an existing database, run once:

```bash
npx wrangler d1 execute plankit --remote --command "ALTER TABLE items ADD COLUMN content_text TEXT"
```

### Scheduled cleanup + login throttling

- A **daily cron** (`triggers.crons` in `wrangler.jsonc`) runs the Worker's `scheduled()`
  handler to purge expired share links and items that have sat in Trash for 30+ days.
- **Login is rate-limited** (10 tries / 60s per IP) via a Cloudflare rate-limit binding
  (`LOGIN_RATE_LIMIT`, declared under `unsafe.bindings`). It's optional — the Worker runs
  fine without it (local dev needs no setup); production picks it up automatically on deploy.

---

## Secrets & config — the Cloudflare way

No single `.env` is used by the Worker. Config lives in three places:

- **Bindings** (D1, R2, assets) and **vars** (`MAX_UPLOAD_BYTES`) are in `wrangler.jsonc`.
- **Local dev secrets** live in `.dev.vars` (gitignored — never committed).
- **Production secrets** are pushed with `wrangler secret put` (stored encrypted).

> The `.env` file holds API tokens for *tooling* (Wrangler / GitHub), not app secrets.
> It's gitignored — keep it private and rotate the tokens if it's ever exposed.

---

## Project layout

```
plankit/
├── wrangler.jsonc          # Worker config: bindings, assets, custom domain, vars
├── schema.sql              # D1 tables (folders, items, shares)
├── vitest.config.mts       # test config: bindings for the simulated D1/R2
├── .github/workflows/ci.yml# typecheck + tests on every push and PR
├── src/
│   ├── index.ts            # the Worker: routing, API, shares, R2 serving
│   ├── auth.ts             # password hashing + signed session cookies
│   ├── http.ts             # Content-Disposition header building
│   └── zip.ts              # streaming ZIP writer for folder downloads
├── public/                 # the frontend (served as static assets)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   ├── md.js               # dependency-free Markdown parser/renderer (shared by app + share pages)
│   ├── vendor/             # highlight.min.js + highlight-theme.css (vendored, not npm)
│   ├── manifest.webmanifest, sw.js, icon-192.png, icon-512.png   # PWA
├── scripts/
│   ├── setup-secrets.mjs   # one-time password + secret generator
│   └── make-icons.mjs      # generates the PWA icons
└── test/                   # the test suite (see "Tests" above)
    ├── setup.ts            # applies schema.sql to the test database
    ├── helpers.ts          # login + authenticated-fetch helpers
    └── *.test.ts           # auth, http, zip, api, md
```

> **Markdown safety.** Notes render to the page by *building DOM nodes* (never `innerHTML`
> of your text), and link URLs pass an allowlist (`http`/`https`/`mailto` only). So even
> though shared notes render on a public page, there is no HTML-injection (XSS) surface.
> The same `md.js` runs in the app and on share pages, so they always look identical.
> Syntax highlighting uses **highlight.js**, vendored locally (not a CDN) so it works
> offline — the only third-party code in the project.

---

## Things worth knowing

- **Share links are unauthenticated by design** — anyone with the URL can view that one
  item until it expires or you revoke it. Mind what you share.
- **Offline cache** — the service worker caches the app shell, so after a deploy your
  phone may show an older copy until you reopen the app / pull to refresh.
- **Max upload** is 25 MB (tunable via `MAX_UPLOAD_BYTES` in `wrangler.jsonc`).
- **iOS** can "Add to Home Screen" but doesn't support the Android share-target (Apple).
