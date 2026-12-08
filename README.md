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

- **Folders** — press **New folder** next to the Folders heading: a blank drawer appears,
  you type its name on the label, press Enter, and the new folder opens ready to fill.
  (Typing a new folder name in the box at the top as you add something also makes one.)
  Rename or delete them anytime.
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
- **Dark / light theme** — dark by default, one-tap light toggle, remembered per device.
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

## How it looks, and why

The design starts from the name. In Scots, to *plank* something is to stow it away
somewhere safe, so the app is built around a **chest of drawers**:

- **Each folder is a drawer front.** It has a brass holder with a paper label (the
  folder name), a brass pull, and a dark gap along the top where the folder's three
  newest pictures stand up like prints in a box. A folder of notes or files shows a
  couple of sheets of paper instead. When you hover over a drawer (or tab to it with the
  keyboard), the contents lift a little, as if you'd eased it open. That's the only
  decorative movement in the app. Everything else moves only in response to you.
- **One accent colour: brass** (`#d6a344`), on a dark "peat and bog-oak" background with
  paper-coloured text. Brass is kept for things you can act on or that mark a folder
  (label holders, pulls, the main button), so it always means something.
- **One typeface, Archivo,** used at different *widths*. It's a "variable" font: a single
  file that can be stretched wide or squeezed narrow. Wide and heavy for the plank-it
  name, narrow for labels (like a label maker), normal for reading.
- **Drawn icons instead of emoji.** Emoji look different on every device. The icons in
  `public/icons.js` are simple line drawings that match the text colour. Files with no
  picture show a little luggage tag with their type (`PDF`, `ZIP`), which tells you more
  than a generic icon.
- **Dark by default,** with light as a toggle. Both themes use the same set of named
  colours (CSS variables at the top of `styles.css`), so changing a colour is a one-line
  edit.

> **Why host the font ourselves?** Loading it from Google Fonts would mean every visit
> pings a third party, and it wouldn't work offline. The font file (about 90 KB,
> Latin characters only) lives in `public/fonts/`, gets cached by the service worker, and
> is covered by the SIL Open Font License (see `public/fonts/LICENSE.md`).

> **Why do the previews come with the folder list?** The home screen needs to know which
> pictures to show for *every* folder. Asking separately for each folder would mean one
> request per folder. Instead, `GET /api/folders` runs one extra query that ranks every
> folder's pictures newest-first and keeps the top three, so it all arrives in one trip.
> Only pictures that already have a small thumbnail are used, so the home screen never
> downloads full-size photos.

> The app icons (`icon-192.png`, `icon-512.png`) are drawn by `scripts/make-icons.mjs`.
> Run `node scripts/make-icons.mjs` after changing its colours or shapes.

---

## Auth — just you, via Google (Cloudflare Access)

There is no password and no login screen in the app. Sign-in is handled by
**Cloudflare Access**, Cloudflare's "front door" service, using your Google account.

- An Access application called **plankit** covers `plankit.clydeford.net`. Its policy
  (the reusable **finance-stevie-only** policy) allows exactly one email address and
  requires the **Google** login method.
- **Instant Auth** is on: Google is the only login method, so you skip Cloudflare's
  "choose how to sign in" page and go straight to Google's account picker.
- The session lasts **30 days** (`720h`), set on the Access application.
- A second Access application, **"plankit share links, manifest and icons (public,
  bypass Access)"**, leaves `/s/*` (public share links), `/manifest.webmanifest` and the
  two icons open to everyone. Everything else needs the Google sign-in.

> **Plain English.** Access is a bouncer at the door: nobody reaches the app at all until
> Google has vouched for them. When Access lets you in, it hands the request a signed
> wristband (a token in the `Cf-Access-Jwt-Assertion` header).
>
> **Why the Worker checks again.** If the app were ever reachable another way (a
> mistyped Access path, a test URL), the bouncer wouldn't be there. So `src/access.ts`
> checks the wristband on every `/api` request: the signature against Cloudflare's
> published public keys, that it was issued for *this* app (the "audience tag",
> `ACCESS_AUD`), by *your* team (`ACCESS_TEAM_DOMAIN`), hasn't expired, and names *your*
> email (`ACCESS_EMAIL`). The free `*.workers.dev` address is also switched off
> (`workers_dev: false`), so the custom domain, with Access in front, is the only way in.

**When the session ends**, API calls start getting redirected to Google. The app spots
this, reloads once (which sends you through Google and straight back), and otherwise
shows a "Your session has ended" screen with a **Sign in with Google** button. **Log out**
goes to `/cdn-cgi/access/logout`, which ends the Access session.

To change who's allowed in, edit the policy in the Cloudflare dashboard (**Zero Trust →
Access → Applications → plankit**) *and* the `ACCESS_EMAIL` secret, because the Worker checks it too.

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

All routes are under `/api` and require a valid Cloudflare Access token, except the public
`GET /s/:token` share links (and the `/s/_/…` files the share page loads).

| Method | Path | Purpose |
|--------|------|---------|
| `GET`  | `/api/me` | `{ authenticated: true }`. Reaching it at all means you're signed in |
| `GET`  | `/api/folders` | list folders with (non-trashed) item counts, plus `previews`: ids of each folder's 3 newest pictures |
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

# 1. Create .dev.vars (gitignored) with:
#      DEV_ACCESS_BYPASS=1
#      ACCESS_EMAIL=you@gmail.com

# 2. Create the local database tables
npm run db:init

# 3. Start the dev server
npm run dev          # → http://127.0.0.1:8787
```

Local dev uses an on-disk fake D1 + R2 (nothing touches your real Cloudflare account)
and reads settings from `.dev.vars`.

> **Signing in locally.** There's no Cloudflare Access in front of `wrangler dev`, so
> `DEV_ACCESS_BYPASS=1` lets requests from your own machine through as you. The Worker
> only honours it when the client IP (`CF-Connecting-IP`) is the loopback address,
> which is what `wrangler dev` sends. In production Cloudflare always sets that header
> to the real visitor's IP, so even if the variable were set there by mistake it
> couldn't open the live site. A test proves exactly that.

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
| `test/http.test.ts` | Download filename headers, including header-injection attempts |
| `test/zip.test.ts` | The hand-rolled ZIP writer — archives are parsed back and CRCs verified |
| `test/api.test.ts` | The API end to end: Access token checks (wrong email/audience/issuer/key, expired, tampered), the item lifecycle, uploads, share links, the PWA share target |
| `test/md.test.ts` | The Markdown parser (and that raw HTML in a note stays inert) |

Access tokens in the tests are signed with a throwaway RSA key generated per run; the
Worker's request for Cloudflare's public keys is answered locally with the matching key
(`test/helpers.ts`). So the real verification code runs, with no network.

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

# 4. Tell the Worker which Google account is allowed in
npx wrangler secret put ACCESS_EMAIL

# 5. Deploy
npm run deploy
```

Then set up Cloudflare Access (Zero Trust → Access → Applications), or use the API:

1. **plankit**: self-hosted, domain `plankit.clydeford.net`, login method **Google only**,
   **Instant Auth** on, session 30 days, policy allowing only your email with the Google
   login method required. Copy its **Application Audience (AUD) tag** into `ACCESS_AUD` in
   `wrangler.jsonc` and deploy again.
2. **plankit share links…**: self-hosted, destinations `plankit.clydeford.net/s`,
   `/manifest.webmanifest`, `/icon-192.png`, `/icon-512.png`, policy **Bypass → Everyone**.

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

### Scheduled cleanup

- A **daily cron** (`triggers.crons` in `wrangler.jsonc`) runs the Worker's `scheduled()`
  handler to purge expired share links and items that have sat in Trash for 30+ days.
- Sign-in throttling and brute-force protection are now Google's and Cloudflare Access's
  job, so the Worker no longer has its own login rate limit.

---

## Secrets & config — the Cloudflare way

No single `.env` is used by the Worker. Config lives in three places:

- **Bindings** (D1, R2, assets) and **vars** (`MAX_UPLOAD_BYTES`, `ACCESS_TEAM_DOMAIN`,
  `ACCESS_AUD`) are in `wrangler.jsonc`. The Access values aren't secret.
- **Local dev settings** live in `.dev.vars` (gitignored — never committed).
- **Production secrets** are pushed with `wrangler secret put` (stored encrypted). There's
  one: `ACCESS_EMAIL`. It's only secret because this repo is public.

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
│   ├── access.ts           # verifies Cloudflare Access's signed sign-in token
│   ├── http.ts             # Content-Disposition header building
│   └── zip.ts              # streaming ZIP writer for folder downloads
├── public/                 # the frontend (served as static assets)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   ├── icons.js            # the app's line icons, drawn as SVG
│   ├── fonts/              # Archivo (self-hosted) + its licence
│   ├── md.js               # dependency-free Markdown parser/renderer (shared by app + share pages)
│   ├── vendor/             # highlight.min.js + highlight-theme.css (vendored, not npm)
│   ├── manifest.webmanifest, sw.js, icon-192.png, icon-512.png   # PWA
├── scripts/
│   └── make-icons.mjs      # generates the PWA icons
└── test/                   # the test suite (see "Tests" above)
    ├── setup.ts            # applies schema.sql to the test database
    ├── helpers.ts          # test Access tokens + authenticated-fetch helpers
    └── *.test.ts           # http, zip, api, md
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
