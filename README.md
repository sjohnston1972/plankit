# plankit

A personal **drop box for anything** — dump text, images and files into folders
and pull them back from any computer in the world. Single user (just you), hosted
entirely on Cloudflare.

- **Live:** https://plankit.clydeford.net
- **Repo:** https://github.com/sjohnston1972/plankit

---

## How it's built (the short version)

Everything runs in **one Cloudflare Worker**. A Worker is a small program that runs
on Cloudflare's edge — there's no server to manage, no machine to keep alive. The
same Worker both serves the website *and* answers the API calls behind it.

```
Browser  ──►  Cloudflare Worker  ──►  D1   (the index: folders + item metadata)
   ▲              │              └──►  R2   (the actual file blobs + thumbnails)
   └── static frontend (HTML/CSS/JS) served straight from /public
```

### The pieces

| Piece | What it is | Why |
|-------|-----------|-----|
| **Worker** | The whole app (API + serving the site) | One thing to deploy, runs everywhere, scales to zero |
| **[Hono](https://hono.dev)** | A tiny routing framework inside the Worker | Keeps the code tidy without dragging in anything heavy |
| **D1** | Cloudflare's SQL database | Holds folders + a lightweight *index* of every item |
| **R2** | Cloudflare's object storage | Holds the heavy stuff — the file bytes + thumbnails |

**Why two stores?** Databases are bad at holding big binary files — slow, awkward,
and they hit size limits fast. R2 is purpose-built for files (a private storage
bucket). So D1 keeps a tidy little index row for each item (which folder, name, size,
upload time, and *where in R2* the blob lives), and R2 holds the actual bytes. This
is the standard Cloudflare pattern.

### How a request is routed

`wrangler.jsonc` sets `assets.run_worker_first: true`, so **every request hits the
Worker first**. The Worker handles anything starting with `/api/`, and hands
everything else to the `ASSETS` binding, which serves the static files in `/public`
(falling back to `index.html` for unknown paths so the single-page app can route
itself). See `src/index.ts` — the last line is the catch-all that does this.

---

## Auth — just you

There's no signup and no users table. Login is a **single password**.

- We never store the password. We store a one-way **PBKDF2 hash** of it in a secret
  called `AUTH_PASSWORD_HASH`. ("Hashing" = scrambling it one-way; even if the data
  leaked, nobody could read your real password.)
- On a correct password, the Worker sets a **signed, HttpOnly, Secure cookie**
  (signed using a secret called `SESSION_SECRET`). That cookie is the wristband that
  says "this browser already logged in," so you don't re-type the password every
  click. "Signed" means the browser can't forge or tamper with it.
- Every `/api/*` route except the login check itself verifies that cookie first.

All of this uses the browser/Worker's built-in **Web Crypto** — no crypto libraries.
See `src/auth.ts`.

---

## Data model (D1)

Two tables. Full schema in `schema.sql`.

- **`folders`** — `id`, `name` (unique), `created_at`
- **`items`** — `id`, `folder_id`, `type` (`text` | `file`), `text_content`,
  `file_key` (R2 key), `thumb_key` (R2 key), `filename`, `mime_type`, `size_bytes`,
  `created_at`

Folders are created **on the fly**: drop something into a folder name that doesn't
exist yet and it's created automatically.

---

## Files & thumbnails

- Uploads stream straight to R2 under a key like `{folder}/{uuid}-{filename}`.
- **Thumbnails are made in your browser** (canvas resize to ~480px) *before* upload,
  then stored in R2 too. Doing it client-side is free and keeps the Worker simple —
  the browser does the resizing instead of us paying for an image service.
- Non-image files get a generic file-type icon instead of a thumbnail.
- Max upload size is **25 MB** (tunable via the `MAX_UPLOAD_BYTES` var in
  `wrangler.jsonc`); anything bigger is rejected with a clear message.

---

## Running it locally

```bash
npm install

# 1. Generate your password + secrets (writes .dev.vars, prints the password ONCE)
node scripts/setup-secrets.mjs
#    └─ or choose your own:  node scripts/setup-secrets.mjs --password "my password"

# 2. Create the local database tables
npm run db:init

# 3. Start the dev server
npm run dev          # → http://127.0.0.1:8787
```

Local dev uses a fake on-disk D1 + R2 (nothing touches your real Cloudflare account)
and reads secrets from `.dev.vars`.

---

## Deploying to production (first time)

You only do steps 1–4 once.

```bash
# 1. Create the real database, then paste the printed database_id into wrangler.jsonc
npx wrangler d1 create plankit

# 2. Create the real storage bucket
npx wrangler r2 bucket create plankit-files

# 3. Create the tables in the real database
npm run db:init:remote

# 4. Push your secrets up (paste the values from .dev.vars when prompted)
npx wrangler secret put AUTH_PASSWORD_HASH
npx wrangler secret put SESSION_SECRET

# 5. Deploy
npm run deploy
```

To put it on `plankit.clydeford.net`, add a custom domain to the Worker in the
Cloudflare dashboard (Workers → plankit → Settings → Domains & Routes), or add a
`routes` entry in `wrangler.jsonc`. The domain must be on your Cloudflare account.

Re-deploying later is just `npm run deploy`.

---

## Secrets & config — the Cloudflare way

There is no single `.env` used by the Worker. Config lives in three places:

- **Bindings** (D1, R2, assets) are declared in `wrangler.jsonc`.
- **Local dev secrets** live in `.dev.vars` (gitignored — never committed).
- **Production secrets** are pushed with `wrangler secret put` (stored encrypted by
  Cloudflare, never in the repo).

> ⚠️ The `.env` file in this folder holds API tokens for *tooling* (wrangler/GitHub),
> not app secrets. It's gitignored. Keep it private and rotate the tokens if it's
> ever exposed.

---

## Project layout

```
plankit/
├── wrangler.jsonc          # Worker config + bindings (D1, R2, assets)
├── schema.sql              # D1 table definitions
├── src/
│   ├── index.ts            # the Worker: routing, API, R2 serving
│   └── auth.ts             # password hashing + signed session cookies
├── public/                 # the frontend (served as static assets)
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── scripts/
    └── setup-secrets.mjs   # one-time password + secret generator
```

---

## API reference

All routes are under `/api`. Everything except `POST /api/login` and `GET /api/me`
requires the session cookie.

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/api/login` | `{ password }` → sets session cookie |
| `POST` | `/api/logout` | clears the cookie |
| `GET`  | `/api/me` | `{ authenticated: bool }` |
| `GET`  | `/api/folders` | list folders with item counts |
| `POST` | `/api/folders` | `{ name }` → create a folder |
| `DELETE` | `/api/folders/:id` | delete a folder + all its items (and R2 blobs) |
| `GET`  | `/api/folders/:id/items` | list items in a folder |
| `POST` | `/api/items/text` | `{ folder, text }` → add a text note (folder auto-created) |
| `POST` | `/api/items/file` | multipart `folder`, `file`, optional `thumbnail` |
| `DELETE` | `/api/items/:id` | delete one item (+ its R2 blobs) |
| `GET`  | `/api/files/:id` | stream the file (`?download` to force download) |
| `GET`  | `/api/thumbs/:id` | stream the thumbnail |
