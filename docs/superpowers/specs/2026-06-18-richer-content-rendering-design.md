# plankit — Richer Content Rendering (design)

**Date:** 2026-06-18
**Status:** Approved (pending implementation plan)

## Summary

Improve how items render in plankit, in four parts:

1. **Markdown notes** — text notes render as formatted Markdown instead of plain text.
2. **Code syntax highlighting** — fenced code blocks get language-aware colouring.
3. **Inline preview** — PDFs and audio open inside the app instead of downloading.
4. **Image gallery navigation** — arrow through a folder's images in the lightbox.

**Approach: hybrid (C).** Hand-rolled, DOM-built Markdown (no XSS surface) for the common
subset, plus **one** vendored library (`highlight.js`) for the genuinely hard part
(multi-language syntax highlighting).

### Non-goals / explicit exclusions

- **No video.** The user does not upload video. This removes the only feature that needed
  HTTP Range support.
- **No backend, database, API, or Worker changes.** This is entirely frontend plus one
  vendored static asset. Files are ≤ 25 MB (the existing cap), so PDFs/audio load whole;
  Range support is unnecessary.
- **No separate raw/rendered toggle.** The existing **✎ Edit** button already shows the
  raw text in a textarea — that is the raw view.
- Non-image, non-PDF, non-audio files keep today's **download-on-click** behaviour.

---

## 1. Markdown notes — safe, hand-rolled renderer

A new pure function:

```
renderMarkdown(text) -> DocumentFragment
```

It builds **DOM nodes directly** (`document.createElement` + `textContent`). It NEVER
assigns `innerHTML` from note text. This eliminates the XSS surface — which matters because
the public `/s/:token` share pages render the same content with no login.

**Supported Markdown subset:**

- Headings (`#` … `######`)
- **Bold** (`**` / `__`) and *italic* (`*` / `_`)
- `inline code` (single backticks)
- Fenced code blocks (```` ```lang ````) → `<pre><code class="language-x">` (see §2)
- Links `[text](url)`
- Unordered lists (`-`, `*`) and ordered lists (`1.`)
- Blockquotes (`>`)
- Horizontal rules (`---`)
- Paragraphs and line breaks

**Link safety (the only user value that becomes an attribute):**

- `href` is validated against an allowlist of protocols: `http:`, `https:`, `mailto:` only.
- Set via `setAttribute("href", …)`, plus `target="_blank"` and `rel="noopener noreferrer"`.
- Any other protocol (e.g. `javascript:`) → the link renders as plain text, not an anchor.

**Integration:**

- `public/app.js` line ~429 changes from
  `el("div", { className: "text-body", textContent: item.text_content })`
  to building the `.text-body` element and appending `renderMarkdown(item.text_content)`.
- `.text-body` CSS shifts from monospace to a normal prose font; only `code` and `pre`
  keep monospace. A note that is just a raw key/snippet (no Markdown syntax) renders as a
  single clean paragraph — visually equivalent to today.
- **Copy (⧉)** still copies the original raw `text_content`, not the rendered text.
- The same renderer is used on the public share page for text items so shared notes look
  identical to in-app notes.

---

## 2. Syntax highlighting — one vendored library

- Vendor a **custom `highlight.js` build** into `public/vendor/`. Curated language set to
  keep size down (~40 KB): js, ts, json, python, bash/shell, html/xml, css, sql, yaml,
  markdown. (Final list confirmed during implementation.)
- After the Markdown renderer emits a fenced `<pre><code class="language-x">`, call
  `hljs.highlightElement()` on it. Unknown or absent language → auto-detect or plain.
- A highlight theme stylesheet whose colours work under the existing light/dark toggle
  (reuse the app's theme class on `<body>` / `<html>`).
- Add the vendored JS + CSS to the **service-worker cached shell** so highlighting works
  offline. Bump the SW cache version.

---

## 3. Inline preview — PDF + audio

- Generalise the lightbox into a **preview overlay** that can hold one of:
  - `<img>` (existing image behaviour, see §4),
  - `<embed>`/`<iframe>` for **PDF**,
  - `<audio controls>` for **audio**.
- In `renderItem` (`app.js` line ~456–459, the non-image branch): if the file's
  `mime_type` is `application/pdf` → open PDF preview; if it starts with `audio/` →
  open audio player; otherwise keep `downloadFile(item.id)`.
- Source is `/api/files/:id` (disposition already defaults to `inline`). No Range needed.

---

## 4. Image gallery navigation

- `openLightbox` is upgraded to receive the **folder's ordered list of image items** and
  the **index** of the clicked one (built by filtering the currently rendered folder items
  for image MIME types).
- Adds: prev/next arrows, **←/→** keyboard navigation, **Esc** to close, **swipe** on
  touch, and an "n / total" counter.
- The image itself no longer closes the overlay on click (so it can be interacted with);
  only the backdrop, a ✕ button, or Esc close it. (This changes the current
  "click anywhere closes" behaviour at line ~894.)

---

## Cross-cutting

- **No schema / API / Worker changes.** Frontend-only plus the vendored asset.
- **Service worker:** bump cache version; add vendored highlight.js + theme CSS to the
  cached app shell.
- **Files touched:** `public/app.js` (renderer, item rendering, preview overlay, gallery),
  `public/styles.css` (prose/code styles, preview overlay, gallery controls, highlight
  theme hookup), `public/sw.js` (cache version + vendored files),
  `public/index.html` (load vendored highlight.js), new files under `public/vendor/`.

## Testing

- **`renderMarkdown`** is a pure function → unit tests, including XSS-injection cases:
  `<script>…`, `javascript:` and `data:` hrefs, `onerror=`/`onload=` attributes, raw HTML
  tags in note text. Assert none produce executable nodes or disallowed attributes.
- **Highlighting, preview overlay, gallery** are DOM/visual → manual verification checklist
  (render a Markdown note with a code block; open a PDF; play an audio file; arrow through
  a folder of images with keyboard, click, and swipe; confirm light + dark themes).
