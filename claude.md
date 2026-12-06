# CLAUDE.md — plankit

## What this is
plankit is a personal "drop box for anything" — a single-user web app where I dump
text, images and files into folders and pull them back from any computer in the world.
Hosted entirely on Cloudflare.

Live URL: https://plankit.clydeford.net
repo: https://github.com/sjohnston1972/plankit
---

## Stack (don't change without asking me first)
- **Cloudflare Worker** — the whole app: API + serving the frontend.
- **Hono** — a small, well-known routing framework that runs inside the Worker. Keeps the
  code tidy without dragging in anything heavy.
- **D1** — Cloudflare's SQL database. Holds text entries and an *index* of every file
  (which folder it's in, its name, size, upload time, and where its thumbnail lives).
- **R2** — Cloudflare's object storage. Holds the actual image/file blobs and their thumbnails.

> **Why two stores?** Databases are bad at holding big binary files — slow, awkward, and
> they hit limits fast. R2 is purpose-built for files (think a private storage bucket).
> So D1 keeps the lightweight tidy index, and R2 holds the heavy stuff. Standard Cloudflare pattern.

- **Frontend** — a single-page app in plain, modern HTML/CSS/JS, served by the Worker.
  No big framework. Minimal but stylish (see **Design**).

---

## Auth — single user (just me), via Google
- One user only. No signup, no "users" table, **no password or login screen in the app**.
- Sign-in is **Cloudflare Access** with **Google** as the only login method (Instant Auth on).
  The Access application "plankit" uses my reusable Steven-only Google policy. A separate
  bypass application leaves `/s/*` (public share links), the manifest and icons public.
- The Worker doesn't just trust Access: it verifies the `Cf-Access-Jwt-Assertion` token on
  every `/api` route (signature, audience `ACCESS_AUD`, issuer `ACCESS_TEAM_DOMAIN`, expiry,
  and that the email is `ACCESS_EMAIL`). See `src/access.ts`. `workers_dev` stays off.

> **Plain English:** Access is the bouncer at the door who checks my Google account. The
> Worker is a second bouncer who checks the wristband Access hands out, so nothing gets in
> even if someone finds a way round the door.

---

## Secrets & config (the Cloudflare way)
There is no single `.env` file in a Worker. Config is split into three places:
- **Bindings** (the D1 database and R2 bucket) and non-secret vars (`ACCESS_TEAM_DOMAIN`,
  `ACCESS_AUD`) are declared in **`wrangler.jsonc`**, not in code.
- **Local dev settings** go in **`.dev.vars`** (must be gitignored): `DEV_ACCESS_BYPASS=1`
  (only honoured for requests from this machine) and `ACCESS_EMAIL`.
- **Production secrets** are pushed up with **`wrangler secret put`**.

Secrets this app needs: `ACCESS_EMAIL` (secret only because the repo is public).
Never commit `.dev.vars`. Never log secret values.

---

## Data model (D1)
- `folders` — `id`, `name` (unique), `created_at`
- `items` — `id`, `folder_id`, `type` (`text` | `file`), `text_content` (nullable),
  `file_key` (nullable, R2 key), `thumb_key` (nullable, R2 key), `filename`, `mime_type`,
  `size_bytes`, `created_at`

---

## Folders
- I can create a folder manually from the interface.
- Folders are also created **on the fly**: if I drop content into a folder name that doesn't
  exist yet, create it automatically.

---

## Files & thumbnails
- Uploads stream straight to R2. Use a key like `{folder}/{uuid}-{filename}`.
- Generate preview thumbnails **client-side** — resize the image in the browser (canvas)
  before upload, and store that thumbnail in R2 too.
  > **Why client-side?** It's free and keeps the Worker simple — the browser does the
  > resizing work instead of us paying for an image service.
- Non-image files (PDFs, etc.) get a generic file-type icon instead of a thumbnail.
- Set a sane max upload size (start at ~25 MB) and reject anything larger with a clear message.

---

## Design
- Minimal, modern, genuinely stylish — not a default-looking template.
- Dark, clean, lots of whitespace, one confident accent colour.
- Home view = a grid of folders. Click a folder → grid of its contents (thumbnails + text cards).
- Drag-and-drop anywhere to upload; a paste/dump box for adding raw text.
- Fully mobile-friendly — I'll use this from my phone as much as my laptop.

---

## How I want you (Claude Code) to work
- **Spec-first.** If anything here is ambiguous, ask me before building it.
- **Teach me.** I'm not a coder. Explain every non-obvious architectural decision in plain
  English in the README as you go.
- **Stay Cloudflare-native.** Prefer built-in Cloudflare features over third-party services.
- **Keep dependencies minimal.**
- **Small commits** with clear, plain-English messages.