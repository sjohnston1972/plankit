# Richer Content Rendering Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make plankit render text notes as Markdown with syntax-highlighted code, preview PDFs and audio inside the app, and arrow through a folder's images in a gallery lightbox.

**Architecture:** Entirely frontend plus one vendored library. A new dependency-free module `public/md.js` parses Markdown into a plain-data node tree (`parseMarkdown`) and builds DOM nodes from it (`buildDom`); user text only ever reaches the page via `textContent`, and link hrefs pass through an allowlist (`sanitizeHref`), so there is no HTML-injection surface. `highlight.js` is vendored locally and applied only to fenced code blocks. The existing lightbox is generalised into a preview overlay that also handles PDF (`<iframe>`), audio (`<audio>`), and image gallery navigation. The public share page renders the same Markdown client-side via the shared module.

**Tech Stack:** Vanilla ES modules (browser), Hono/Cloudflare Worker (unchanged logic), `highlight.js` (vendored static asset), Node's built-in test runner (`node --test`) for the pure parser functions.

## Global Constraints

- No new runtime npm dependencies. Testing uses Node's built-in `node:test` / `node:assert` — no test-runner install. `highlight.js` is a **vendored static file**, not an npm dependency.
- No D1 schema, no new API routes, no change to Worker request logic. The only `src/` edit is the HTML string in `sharedTextPage`.
- User-supplied note text must never be assigned via `innerHTML`. Build DOM with `createElement` + `textContent`. The only user value that becomes an attribute is a link `href`, and only after `sanitizeHref` returns non-null.
- Allowed link protocols: `http:`, `https:`, `mailto:` only. Anything else renders as plain text.
- No video support. Non-image, non-PDF, non-audio files keep the existing download-on-click behaviour.
- Files are ≤ 25 MB (existing cap); no HTTP Range support is added.
- Branding is **plank-it** in UI copy; internal keys stay `plankit`.

---

### Task 1: Markdown core module + pure-function tests

**Files:**
- Create: `public/md.js`
- Create: `test/md.test.mjs`
- Modify: `package.json` (add `test` script)

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `sanitizeHref(raw: string) => string | null` — returns the original href string if its protocol (resolved against a base, so relative URLs count) is in the allowlist, else `null`.
  - `parseInline(text: string) => InlineNode[]` where `InlineNode` is one of `{type:"text",value}`, `{type:"code",value}`, `{type:"strong",children}`, `{type:"em",children}`, `{type:"link",href,children}`.
  - `parseMarkdown(text: string) => BlockNode[]` where `BlockNode` is one of `{type:"heading",level,children}`, `{type:"paragraph",children}`, `{type:"code",lang,text}`, `{type:"blockquote",children}`, `{type:"list",ordered,items}` (items = `InlineNode[][]`), `{type:"hr"}`.
  - `buildDom(blocks: BlockNode[]) => DocumentFragment` (browser-only; references `document` inside the function body, never at module top level).
  - `renderMarkdown(text: string) => DocumentFragment` = `buildDom(parseMarkdown(text))`.

- [ ] **Step 1: Write the failing tests**

Create `test/md.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeHref, parseInline, parseMarkdown } from "../public/md.js";

test("sanitizeHref allows http/https/mailto and relative", () => {
  assert.equal(sanitizeHref("https://example.com"), "https://example.com");
  assert.equal(sanitizeHref("http://example.com"), "http://example.com");
  assert.equal(sanitizeHref("mailto:a@b.com"), "mailto:a@b.com");
  assert.equal(sanitizeHref("/folder/x"), "/folder/x");
});

test("sanitizeHref rejects dangerous protocols", () => {
  assert.equal(sanitizeHref("javascript:alert(1)"), null);
  assert.equal(sanitizeHref("data:text/html,<script>"), null);
  assert.equal(sanitizeHref("vbscript:msgbox"), null);
  assert.equal(sanitizeHref(123), null);
});

test("parseInline handles bold, italic, code, links", () => {
  assert.deepEqual(parseInline("a **b** c"), [
    { type: "text", value: "a " },
    { type: "strong", children: [{ type: "text", value: "b" }] },
    { type: "text", value: " c" },
  ]);
  assert.deepEqual(parseInline("`x`"), [{ type: "code", value: "x" }]);
  assert.deepEqual(parseInline("[t](https://e.com)"), [
    { type: "link", href: "https://e.com", children: [{ type: "text", value: "t" }] },
  ]);
});

test("parseMarkdown handles headings, fenced code, lists", () => {
  const blocks = parseMarkdown("# Title\n\n```js\nconst a=1;\n```\n\n- one\n- two");
  assert.equal(blocks[0].type, "heading");
  assert.equal(blocks[0].level, 1);
  assert.deepEqual(blocks[1], { type: "code", lang: "js", text: "const a=1;" });
  assert.equal(blocks[2].type, "list");
  assert.equal(blocks[2].ordered, false);
  assert.equal(blocks[2].items.length, 2);
});

test("raw HTML in note text is treated as literal text, never markup", () => {
  const blocks = parseMarkdown("<script>alert(1)</script>");
  assert.equal(blocks[0].type, "paragraph");
  assert.deepEqual(blocks[0].children, [{ type: "text", value: "<script>alert(1)</script>" }]);
});

test("link with javascript: href parses but sanitizes to null", () => {
  const blocks = parseMarkdown("[click](javascript:alert(1))");
  const link = blocks[0].children.find((n) => n.type === "link");
  assert.ok(link);
  assert.equal(sanitizeHref(link.href), null);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/`
Expected: FAIL — `Cannot find module '../public/md.js'` (file does not exist yet).

- [ ] **Step 3: Implement `public/md.js`**

Create `public/md.js`:

```js
// plank-it Markdown renderer — dependency-free.
//
// Three layers:
//   parseMarkdown(text) -> block nodes (pure data, no DOM)   ← unit-tested
//   buildDom(blocks)    -> DocumentFragment (browser only)
//   renderMarkdown(text)-> DocumentFragment (parse + build)
//
// Security: user text only reaches the page via textContent. The single
// exception is a link href, which must pass sanitizeHref first. So there is
// no HTML-injection surface even though the same notes render on the public
// (unauthenticated) share page.

const ALLOWED_PROTOCOLS = ["http:", "https:", "mailto:"];

export function sanitizeHref(raw) {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  try {
    // Resolve against a base so relative URLs ("/x", "page") are allowed too.
    const parsed = new URL(url, "https://plankit.invalid/");
    return ALLOWED_PROTOCOLS.includes(parsed.protocol) ? url : null;
  } catch {
    return null;
  }
}

export function parseInline(text) {
  const nodes = [];
  let buf = "";
  let i = 0;
  const n = text.length;
  const flush = () => { if (buf) { nodes.push({ type: "text", value: buf }); buf = ""; } };

  while (i < n) {
    const c = text[i];

    // inline code `...`
    if (c === "`") {
      const end = text.indexOf("`", i + 1);
      if (end !== -1) { flush(); nodes.push({ type: "code", value: text.slice(i + 1, end) }); i = end + 1; continue; }
    }
    // link [label](href)
    if (c === "[") {
      const close = text.indexOf("]", i + 1);
      if (close !== -1 && text[close + 1] === "(") {
        const paren = text.indexOf(")", close + 2);
        if (paren !== -1) {
          flush();
          nodes.push({ type: "link", href: text.slice(close + 2, paren), children: parseInline(text.slice(i + 1, close)) });
          i = paren + 1; continue;
        }
      }
    }
    // strong **...** or __...__
    if ((c === "*" || c === "_") && text[i + 1] === c) {
      const marker = c + c;
      const end = text.indexOf(marker, i + 2);
      if (end !== -1) { flush(); nodes.push({ type: "strong", children: parseInline(text.slice(i + 2, end)) }); i = end + 2; continue; }
    }
    // emphasis *...* or _..._
    if (c === "*" || c === "_") {
      const end = text.indexOf(c, i + 1);
      if (end > i + 1) { flush(); nodes.push({ type: "em", children: parseInline(text.slice(i + 1, end)) }); i = end + 1; continue; }
    }
    buf += c; i++;
  }
  flush();
  return nodes;
}

export function parseMarkdown(text) {
  const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*$/.test(line)) { i++; continue; }

    const fence = line.match(/^```(.*)$/);
    if (fence) {
      const lang = fence[1].trim();
      const code = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { code.push(lines[i]); i++; }
      i++; // consume closing fence (if present)
      blocks.push({ type: "code", lang, text: code.join("\n") });
      continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { blocks.push({ type: "heading", level: h[1].length, children: parseInline(h[2].trim()) }); i++; continue; }

    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { blocks.push({ type: "hr" }); i++; continue; }

    if (/^\s*>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { quote.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
      blocks.push({ type: "blockquote", children: parseMarkdown(quote.join("\n")) });
      continue;
    }

    const ulRe = /^\s*[-*]\s+(.*)$/;
    const olRe = /^\s*\d+\.\s+(.*)$/;
    if (ulRe.test(line) || olRe.test(line)) {
      const ordered = olRe.test(line);
      const itemRe = ordered ? olRe : ulRe;
      const items = [];
      while (i < lines.length && itemRe.test(lines[i])) { items.push(parseInline(lines[i].match(itemRe)[1])); i++; }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const para = [];
    const isSpecial = (l) =>
      /^\s*$/.test(l) || /^```/.test(l) || /^#{1,6}\s/.test(l) || /^\s*>/.test(l) ||
      ulRe.test(l) || olRe.test(l) || /^\s*(---|\*\*\*|___)\s*$/.test(l);
    while (i < lines.length && !isSpecial(lines[i])) { para.push(lines[i]); i++; }
    blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
  }
  return blocks;
}

function buildInline(nodes, parent) {
  for (const node of nodes) {
    if (node.type === "text") {
      parent.appendChild(document.createTextNode(node.value));
    } else if (node.type === "code") {
      const e = document.createElement("code");
      e.textContent = node.value;
      parent.appendChild(e);
    } else if (node.type === "strong") {
      const e = document.createElement("strong");
      buildInline(node.children, e);
      parent.appendChild(e);
    } else if (node.type === "em") {
      const e = document.createElement("em");
      buildInline(node.children, e);
      parent.appendChild(e);
    } else if (node.type === "link") {
      const href = sanitizeHref(node.href);
      if (href) {
        const a = document.createElement("a");
        a.setAttribute("href", href);
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
        buildInline(node.children, a);
        parent.appendChild(a);
      } else {
        buildInline(node.children, parent); // unsafe href → label as plain text
      }
    }
  }
}

export function buildDom(blocks) {
  const frag = document.createDocumentFragment();
  for (const b of blocks) {
    if (b.type === "heading") {
      const e = document.createElement("h" + b.level);
      buildInline(b.children, e);
      frag.appendChild(e);
    } else if (b.type === "paragraph") {
      const e = document.createElement("p");
      buildInline(b.children, e);
      frag.appendChild(e);
    } else if (b.type === "hr") {
      frag.appendChild(document.createElement("hr"));
    } else if (b.type === "code") {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      if (b.lang) code.className = "language-" + b.lang.replace(/[^\w+-]/g, "");
      code.textContent = b.text;
      pre.appendChild(code);
      frag.appendChild(pre);
    } else if (b.type === "blockquote") {
      const e = document.createElement("blockquote");
      e.appendChild(buildDom(b.children));
      frag.appendChild(e);
    } else if (b.type === "list") {
      const list = document.createElement(b.ordered ? "ol" : "ul");
      for (const item of b.items) {
        const li = document.createElement("li");
        buildInline(item, li);
        list.appendChild(li);
      }
      frag.appendChild(list);
    }
  }
  return frag;
}

export function renderMarkdown(text) {
  return buildDom(parseMarkdown(text));
}
```

- [ ] **Step 4: Add the test script to `package.json`**

In `package.json`, add to the `scripts` object (after `"typecheck"`):

```json
    "test": "node --test test/"
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — all tests in `test/md.test.mjs` green.

- [ ] **Step 6: Commit**

```bash
git add public/md.js test/md.test.mjs package.json
git commit -m "feat: dependency-free Markdown parser + renderer with link sanitisation"
```

---

### Task 2: Render notes as Markdown in the app

**Files:**
- Modify: `public/app.js` (add import at top; change `.text-body` build at line ~429)
- Modify: `public/styles.css` (prose vs. monospace styling for `.text-body`)

**Interfaces:**
- Consumes: `renderMarkdown` from Task 1.
- Produces: notes display rendered Markdown. Code blocks render as plain `<pre><code>` (colouring added in Task 3). Copy (⧉) still copies raw `item.text_content`.

- [ ] **Step 1: Import the renderer**

At the top of `public/app.js`, immediately after the file's opening comment block (before `const $ =`), add:

```js
import { renderMarkdown } from "/md.js";
```

- [ ] **Step 2: Render Markdown into the note body**

In `public/app.js`, replace the current line ~429:

```js
    const body = el("div", { className: "text-body", textContent: item.text_content });
```

with:

```js
    const body = el("div", { className: "text-body" });
    body.appendChild(renderMarkdown(item.text_content || ""));
```

(Leave the surrounding `head`, `meta`, collapse logic, and Copy/Edit buttons untouched — Copy already reads `item.text_content`.)

- [ ] **Step 3: Add prose + code styling**

In `public/styles.css`, append:

```css
/* Rendered Markdown in note bodies */
.text-body { font-family: inherit; }
.text-body h1, .text-body h2, .text-body h3,
.text-body h4, .text-body h5, .text-body h6 { margin: .6em 0 .3em; line-height: 1.25; }
.text-body h1 { font-size: 1.4em; }
.text-body h2 { font-size: 1.25em; }
.text-body h3 { font-size: 1.1em; }
.text-body p { margin: .5em 0; }
.text-body ul, .text-body ol { margin: .5em 0; padding-left: 1.4em; }
.text-body li { margin: .15em 0; }
.text-body a { color: var(--accent, #6b5cf0); text-decoration: underline; }
.text-body blockquote { margin: .6em 0; padding: .2em .9em; border-left: 3px solid var(--accent, #6b5cf0); opacity: .9; }
.text-body hr { border: none; border-top: 1px solid currentColor; opacity: .2; margin: 1em 0; }
.text-body code {
  font-family: ui-monospace, "Cascadia Code", Menlo, Consolas, monospace;
  font-size: .9em; padding: .1em .35em; border-radius: 6px;
  background: rgba(127,127,127,.16);
}
.text-body pre {
  margin: .6em 0; padding: 14px 16px; border-radius: 12px; overflow-x: auto;
  background: rgba(127,127,127,.12);
}
.text-body pre code { background: none; padding: 0; font-size: .85em; }
```

> If `--accent` is not already defined in `:root`, replace `var(--accent, #6b5cf0)` with `#6b5cf0` here.

- [ ] **Step 4: Manual verification**

Run: `npm run dev`, then in the browser:
1. Add a note containing `# Heading`, `**bold**`, `- a` / `- b`, a `[link](https://example.com)`, and a fenced ```` ```js ```` block.
2. Confirm: heading is large, bold is bold, list is bulleted, link opens in a new tab, code block is monospace in a tinted box.
3. Add a note that is just a raw key (e.g. `ssh-rsa AAAAB3...`) — confirm it renders as a single clean line.
4. Click ⧉ Copy — confirm the clipboard has the raw Markdown source, not rendered text.
5. Add a note `[x](javascript:alert(1))` — confirm "x" shows as plain text (no link) and nothing executes.

- [ ] **Step 5: Commit**

```bash
git add public/app.js public/styles.css
git commit -m "feat: render text notes as Markdown"
```

---

### Task 3: Syntax highlighting for code blocks

**Files:**
- Create: `public/vendor/highlight.min.js` (downloaded)
- Create: `public/vendor/highlight-theme.css`
- Modify: `public/index.html` (load the two vendored files)
- Modify: `public/app.js` (apply highlighting after rendering Markdown)
- Modify: `public/styles.css` (highlight palette variables for light/dark)
- Modify: `public/sw.js` (bump cache version; add vendored files to shell)

**Interfaces:**
- Consumes: `window.hljs` (global from the vendored library); `.language-*` classes emitted by `buildDom` (Task 1); note rendering (Task 2).
- Produces: `highlightWithin(root: Element)` helper in `app.js`; coloured code blocks.

- [ ] **Step 1: Download highlight.js (common build)**

Run:

```bash
mkdir -p public/vendor
curl -L -o public/vendor/highlight.min.js https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.10.0/highlight.min.js
```

Verify it downloaded (non-trivial size, defines `hljs`):

```bash
test -s public/vendor/highlight.min.js && grep -c "hljs" public/vendor/highlight.min.js
```

Expected: file exists and the grep count is > 0.

- [ ] **Step 2: Create the variable-driven highlight theme**

Create `public/vendor/highlight-theme.css`:

```css
/* highlight.js token classes mapped onto CSS variables, so the same file
   themes both the app (var values set under :root / [data-theme=dark] in
   styles.css) and the share page (vars set via prefers-color-scheme). */
.hljs { color: var(--hl-fg, inherit); background: transparent; }
.hljs-comment, .hljs-quote { color: var(--hl-comment, #6a737d); font-style: italic; }
.hljs-keyword, .hljs-selector-tag, .hljs-built_in, .hljs-literal, .hljs-type { color: var(--hl-keyword, #d73a49); }
.hljs-string, .hljs-attr, .hljs-template-tag, .hljs-addition { color: var(--hl-string, #032f62); }
.hljs-number, .hljs-symbol, .hljs-meta { color: var(--hl-number, #005cc5); }
.hljs-title, .hljs-section, .hljs-name { color: var(--hl-title, #6f42c1); }
.hljs-attribute, .hljs-variable, .hljs-tag { color: var(--hl-attr, #22863a); }
.hljs-emphasis { font-style: italic; }
.hljs-strong { font-weight: 600; }
```

- [ ] **Step 3: Define the palette variables (light + dark)**

In `public/styles.css`, append:

```css
/* highlight.js palette — light (default) */
:root {
  --hl-fg: #1b1c24; --hl-comment: #6a737d; --hl-keyword: #d73a49;
  --hl-string: #032f62; --hl-number: #005cc5; --hl-title: #6f42c1; --hl-attr: #22863a;
}
:root[data-theme="dark"] {
  --hl-fg: #e9e9ee; --hl-comment: #8b949e; --hl-keyword: #ff7b72;
  --hl-string: #a5d6ff; --hl-number: #79c0ff; --hl-title: #d2a8ff; --hl-attr: #7ee787;
}
```

- [ ] **Step 4: Load the vendored files in `index.html`**

In `public/index.html`, after the existing `<link rel="stylesheet" href="/styles.css" />` (line ~15), add:

```html
    <link rel="stylesheet" href="/vendor/highlight-theme.css" />
```

And immediately before the `<script src="/app.js" type="module"></script>` line (~137), add:

```html
    <script src="/vendor/highlight.min.js"></script>
```

(The classic script runs before the deferred module, so `window.hljs` is ready when notes render.)

- [ ] **Step 5: Apply highlighting after rendering Markdown**

In `public/app.js`, add this helper (place it just above `function renderItem`):

```js
function highlightWithin(root) {
  if (!window.hljs) return;
  root.querySelectorAll("pre code").forEach((block) => {
    try { window.hljs.highlightElement(block); } catch {}
  });
}
```

Then in the note branch (the lines added in Task 2), call it after appending the fragment:

```js
    const body = el("div", { className: "text-body" });
    body.appendChild(renderMarkdown(item.text_content || ""));
    highlightWithin(body);
```

- [ ] **Step 6: Update the service worker**

In `public/sw.js`:
- Change `const CACHE = "plankit-v1";` to `const CACHE = "plankit-v2";`
- Change the `SHELL` array to include the new files:

```js
const SHELL = [
  "/", "/index.html", "/styles.css", "/app.js", "/md.js",
  "/vendor/highlight.min.js", "/vendor/highlight-theme.css",
  "/icon-192.png", "/icon-512.png",
];
```

- [ ] **Step 7: Manual verification**

Run: `npm run dev`, then:
1. View the note from Task 2 with the ```` ```js ```` block — confirm keywords/strings/numbers are coloured.
2. Toggle dark mode (🌙) — confirm the code colours switch to the dark palette and stay readable.
3. Add a ```` ```python ```` block — confirm it highlights too (common build covers it).
4. Add a fenced block with no language — confirm it still renders (auto-detected or plain), no error in console.

- [ ] **Step 8: Commit**

```bash
git add public/vendor/highlight.min.js public/vendor/highlight-theme.css public/index.html public/app.js public/styles.css public/sw.js
git commit -m "feat: syntax-highlight fenced code blocks (vendored highlight.js)"
```

---

### Task 4: Inline preview for PDF and audio

**Files:**
- Modify: `public/index.html` (generalise the lightbox markup)
- Modify: `public/app.js` (preview overlay logic; branch the file-click handler)
- Modify: `public/styles.css` (overlay content styles)

**Interfaces:**
- Consumes: the `el` helper; `/api/files/:id`.
- Produces: overlay control functions used here and in Task 5 — `openOverlay()`, `closeOverlay()`, `openPreview(node)`. Item-type entry points `openPdf(item)`, `openAudio(item)`.

> NOTE: This task rewrites the lightbox markup and the `openLightbox`/close logic. Task 5 extends the same overlay for gallery navigation. Implement Task 4 first; image clicks will be re-wired in Task 5. To keep images working between tasks, this task provides a temporary single-image `openImage(item)` that Task 5 replaces.

- [ ] **Step 1: Generalise the lightbox markup**

In `public/index.html`, replace line ~101:

```html
    <div id="lightbox" class="lightbox hidden"><img id="lightbox-img" alt="" /></div>
```

with:

```html
    <div id="lightbox" class="lightbox hidden" aria-hidden="true">
      <button class="lb-close" id="lb-close" aria-label="Close">✕</button>
      <button class="lb-nav lb-prev" id="lb-prev" aria-label="Previous">‹</button>
      <div class="lb-stage" id="lb-stage"></div>
      <button class="lb-nav lb-next" id="lb-next" aria-label="Next">›</button>
      <div class="lb-counter" id="lb-counter"></div>
    </div>
```

- [ ] **Step 2: Replace the lightbox logic**

In `public/app.js`, replace the entire existing Lightbox block (the `openLightbox` function ~line 888–896 and its click handler):

```js
// ── Lightbox ─────────────────────────────────────────────────────────────────
function openLightbox(src) {
  $("#lightbox-img").src = src;
  $("#lightbox").classList.remove("hidden");
}
$("#lightbox").addEventListener("click", () => {
  $("#lightbox").classList.add("hidden");
  $("#lightbox-img").src = "";
});
```

with:

```js
// ── Preview overlay (images, PDF, audio) ─────────────────────────────────────
const lb = $("#lightbox");
const lbStage = $("#lb-stage");
const lbCounter = $("#lb-counter");

function openOverlay() {
  lb.classList.remove("hidden");
  lb.setAttribute("aria-hidden", "false");
}
function closeOverlay() {
  lb.classList.add("hidden");
  lb.setAttribute("aria-hidden", "true");
  lbStage.innerHTML = "";
  lbCounter.textContent = "";
}
function showNav(show) {
  $("#lb-prev").style.display = show ? "" : "none";
  $("#lb-next").style.display = show ? "" : "none";
}
// Show a single arbitrary node (PDF/audio); no gallery.
function openPreview(node) {
  lbStage.innerHTML = "";
  showNav(false);
  lbCounter.textContent = "";
  lbStage.appendChild(node);
  openOverlay();
}
function openPdf(item) {
  openPreview(el("iframe", { className: "lb-frame", src: `/api/files/${item.id}` }));
}
function openAudio(item) {
  openPreview(el("audio", { className: "lb-audio", controls: true, src: `/api/files/${item.id}` }));
}
// Temporary single-image opener; replaced by the gallery version in Task 5.
function openImage(item) {
  openPreview(el("img", { className: "lb-img", src: `/api/files/${item.id}`, alt: item.filename }));
}

$("#lb-close").addEventListener("click", closeOverlay);
lb.addEventListener("click", (e) => { if (e.target === lb) closeOverlay(); }); // backdrop only
document.addEventListener("keydown", (e) => {
  if (lb.classList.contains("hidden")) return;
  if (e.key === "Escape") closeOverlay();
});
```

- [ ] **Step 3: Branch the file-click handlers in `renderItem`**

In `public/app.js`, the image branch currently (line ~454) reads:

```js
      img.addEventListener("click", () => openLightbox(`/api/files/${item.id}`));
```

Change it to:

```js
      img.addEventListener("click", () => openImage(item));
```

And the non-image branch (lines ~456–459) currently reads:

```js
      const face = el("div", { className: "file-face", textContent: iconFor(item.filename) });
      face.addEventListener("click", () => downloadFile(item.id));
      card.append(face);
```

Change the handler to branch on MIME type:

```js
      const face = el("div", { className: "file-face", textContent: iconFor(item.filename) });
      const mime = item.mime_type || "";
      if (mime === "application/pdf") face.addEventListener("click", () => openPdf(item));
      else if (mime.startsWith("audio/")) face.addEventListener("click", () => openAudio(item));
      else face.addEventListener("click", () => downloadFile(item.id));
      card.append(face);
```

- [ ] **Step 4: Overlay styles**

In `public/styles.css`, find the existing `.lightbox` rule. Keep its full-screen/backdrop/centering properties, but remove any rule that styles `#lightbox-img` (that id no longer exists). Append:

```css
.lb-stage { max-width: 92vw; max-height: 88vh; display: flex; align-items: center; justify-content: center; }
.lb-img { max-width: 92vw; max-height: 88vh; object-fit: contain; border-radius: 8px; }
.lb-frame { width: 92vw; height: 88vh; border: none; border-radius: 8px; background: #fff; }
.lb-audio { width: min(92vw, 520px); }
.lb-close, .lb-nav {
  position: absolute; background: rgba(0,0,0,.45); color: #fff; border: none;
  cursor: pointer; border-radius: 999px; line-height: 1;
}
.lb-close { top: 18px; right: 18px; width: 40px; height: 40px; font-size: 18px; }
.lb-nav { top: 50%; transform: translateY(-50%); width: 46px; height: 46px; font-size: 28px; }
.lb-prev { left: 14px; }
.lb-next { right: 14px; }
.lb-counter { position: absolute; bottom: 18px; left: 50%; transform: translateX(-50%); color: #fff; font-size: 13px; opacity: .85; }
```

- [ ] **Step 5: Manual verification**

Run: `npm run dev`, then:
1. Upload a small PDF, click it → opens in an inline frame; ✕, Esc, and backdrop click all close it.
2. Upload an mp3, click it → an audio player appears and plays.
3. Upload a `.zip` (or other non-previewable type), click it → it still downloads (unchanged).
4. Click an image → it still opens (single image, via the temporary `openImage`).

- [ ] **Step 6: Commit**

```bash
git add public/index.html public/app.js public/styles.css
git commit -m "feat: inline preview for PDF and audio in the overlay"
```

---

### Task 5: Image gallery navigation

**Files:**
- Modify: `public/app.js` (gallery state; replace `openImage`; wire prev/next/keys/swipe; set the image list per view)

**Interfaces:**
- Consumes: overlay functions from Task 4 (`openOverlay`, `showNav`, `lbStage`, `lbCounter`).
- Produces: `openImageGallery(images: Item[], index: number)`; module-level `currentImages` set by each view that renders items.

- [ ] **Step 1: Add gallery state and the gallery opener**

In `public/app.js`, replace the temporary `openImage` function from Task 4:

```js
// Temporary single-image opener; replaced by the gallery version in Task 5.
function openImage(item) {
  openPreview(el("img", { className: "lb-img", src: `/api/files/${item.id}`, alt: item.filename }));
}
```

with the gallery implementation:

```js
let galleryItems = [];
let galleryIndex = -1;
let touchStartX = null;

function renderGalleryImage() {
  const item = galleryItems[galleryIndex];
  if (!item) return;
  lbStage.innerHTML = "";
  lbStage.appendChild(el("img", { className: "lb-img", src: `/api/files/${item.id}`, alt: item.filename }));
  lbCounter.textContent = galleryItems.length > 1 ? `${galleryIndex + 1} / ${galleryItems.length}` : "";
  showNav(galleryItems.length > 1);
}
function galleryStep(delta) {
  if (galleryItems.length < 2) return;
  galleryIndex = (galleryIndex + delta + galleryItems.length) % galleryItems.length;
  renderGalleryImage();
}
function openImageGallery(images, index) {
  galleryItems = images;
  galleryIndex = index;
  openOverlay();
  renderGalleryImage();
}
// Open a single image (used when there is no surrounding list).
function openImage(item) {
  openImageGallery([item], 0);
}

$("#lb-prev").addEventListener("click", (e) => { e.stopPropagation(); galleryStep(-1); });
$("#lb-next").addEventListener("click", (e) => { e.stopPropagation(); galleryStep(1); });
lbStage.addEventListener("touchstart", (e) => { touchStartX = e.changedTouches[0].clientX; }, { passive: true });
lbStage.addEventListener("touchend", (e) => {
  if (touchStartX === null) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  touchStartX = null;
  if (Math.abs(dx) > 40) galleryStep(dx < 0 ? 1 : -1);
});
```

- [ ] **Step 2: Extend the keydown handler for arrows**

In `public/app.js`, the keydown handler added in Task 4 reads:

```js
document.addEventListener("keydown", (e) => {
  if (lb.classList.contains("hidden")) return;
  if (e.key === "Escape") closeOverlay();
});
```

Replace it with:

```js
document.addEventListener("keydown", (e) => {
  if (lb.classList.contains("hidden")) return;
  if (e.key === "Escape") closeOverlay();
  else if (e.key === "ArrowLeft") galleryStep(-1);
  else if (e.key === "ArrowRight") galleryStep(1);
});
```

- [ ] **Step 3: Reset gallery state on close**

In `public/app.js`, update `closeOverlay` (from Task 4) to also clear gallery state. Change it to:

```js
function closeOverlay() {
  lb.classList.add("hidden");
  lb.setAttribute("aria-hidden", "true");
  lbStage.innerHTML = "";
  lbCounter.textContent = "";
  galleryItems = [];
  galleryIndex = -1;
}
```

- [ ] **Step 4: Set the image list per view and open the gallery from clicks**

In `public/app.js`, add a module-level declaration near the other state (just after `let state = …` at line ~23):

```js
let currentImages = [];
```

In `loadFolder` (line ~403), set it just before the render loop:

```js
  currentImages = data.items.filter((i) => i.type === "file" && (i.mime_type || "").startsWith("image/"));
  const grid = el("div", { className: "grid-items" });
  for (const item of data.items) grid.append(renderItem(item));
```

In the search-results renderer (the function around line ~334–345 that builds result cards from search `data.items`), add the same assignment just before its render loop:

```js
  currentImages = data.items.filter((i) => i.type === "file" && (i.mime_type || "").startsWith("image/"));
```

Then change the image click handler in `renderItem` (set in Task 4) from:

```js
      img.addEventListener("click", () => openImage(item));
```

to open the gallery positioned at this image:

```js
      img.addEventListener("click", () => {
        const idx = currentImages.findIndex((x) => x.id === item.id);
        openImageGallery(currentImages.length ? currentImages : [item], idx < 0 ? 0 : idx);
      });
```

- [ ] **Step 5: Manual verification**

Run: `npm run dev`, then:
1. Open a folder with 3+ images. Click one → opens in the overlay with a "n / total" counter and ‹ › arrows.
2. Click ‹ / › → cycles through images (wraps at ends).
3. Press ← / → → same navigation; Esc closes.
4. On a touch device (or devtools touch emulation), swipe left/right → navigates.
5. A folder with exactly one image → no arrows, no counter.
6. Run a search that returns images, click one → gallery navigates the result set.
7. Confirm PDF/audio preview from Task 4 still works (no arrows for those).

- [ ] **Step 6: Commit**

```bash
git add public/app.js
git commit -m "feat: image gallery navigation (arrows, keyboard, swipe) in the lightbox"
```

---

### Task 6: Markdown on the public share page

**Files:**
- Modify: `src/index.ts` (`sharedTextPage` HTML string only)

**Interfaces:**
- Consumes: `/md.js` (served as a static asset); `/vendor/highlight.min.js` + `/vendor/highlight-theme.css` from Task 3.
- Produces: shared text pages render the same Markdown + highlighting as the app, client-side. No server-side Markdown logic.

- [ ] **Step 1: Render Markdown client-side in `sharedTextPage`**

In `src/index.ts`, replace the body of `sharedTextPage` (line ~100). The raw note text must be embedded safely as JSON inside a `<script>` and rendered by the shared module — never interpolated into HTML. Replace the function with:

```ts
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
  .body p{margin:.5em 0}.body pre{background:rgba(127,127,127,.12);padding:14px 16px;border-radius:12px;overflow-x:auto}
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
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck`
Expected: PASS (no TypeScript errors).

- [ ] **Step 3: Manual verification**

Run: `npm run dev`, then:
1. Create a note with Markdown + a fenced code block. Create a share link for it (🔗).
2. Open the share URL in a private/incognito window (no session) → confirm it renders formatted Markdown with highlighted code, in both OS light and dark modes.
3. Confirm a plain-text note still shows cleanly.
4. Confirm file shares (`/s/:token` for an image/PDF) still stream as before.

- [ ] **Step 4: Commit**

```bash
git add src/index.ts
git commit -m "feat: render Markdown on public share pages (client-side, shared module)"
```

---

## Self-Review

**Spec coverage:**
- Markdown notes → Task 1 (parser) + Task 2 (wiring). ✓
- Code syntax highlighting → Task 3. ✓
- Inline PDF/audio preview → Task 4. ✓
- Image gallery navigation → Task 5. ✓
- Same renderer on public share page → Task 6. ✓
- No backend/API/schema change (except the `sharedTextPage` HTML string, explicitly the only `src/` edit) → honoured. ✓
- XSS-safe (DOM-built, link allowlist) → Task 1 code + tests; `<script>`/`javascript:` cases covered. ✓
- Edit = raw view, no separate toggle → no toggle added; Copy reads raw text. ✓
- Non-previewable files still download → Task 4 Step 3 `else` branch. ✓
- Offline/PWA → Task 3 Step 6 caches `md.js` + vendored files, bumps version. ✓

**Placeholder scan:** No TBD/TODO; every code step contains full content. ✓

**Type/name consistency:** `openOverlay`/`closeOverlay`/`openPreview`/`showNav`/`lbStage`/`lbCounter` defined in Task 4 and reused in Task 5; `openImageGallery`/`galleryStep`/`renderGalleryImage`/`currentImages`/`galleryItems`/`galleryIndex` consistent within Task 5; `renderMarkdown`/`sanitizeHref`/`parseMarkdown`/`parseInline` consistent across Tasks 1, 2, 6; `highlightWithin` (Task 3) and the share page's inline highlight loop use the same `pre code` selector. CSS variable names (`--hl-*`) match between `highlight-theme.css`, `styles.css`, and the share page. ✓
