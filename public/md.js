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
    // Underscore emphasis only fires at word boundaries, so intraword
    // underscores (snake_case_name, a_b_c) stay literal — matching CommonMark.
    // Asterisks fire anywhere (a*b*c → a<em>b</em>c).
    const isWord = (ch) => ch !== undefined && /[A-Za-z0-9]/.test(ch);
    const boundaryOk = (openPrev, closeNext) => c !== "_" || (!isWord(openPrev) && !isWord(closeNext));

    // strong **...** or __...__
    if ((c === "*" || c === "_") && text[i + 1] === c) {
      const marker = c + c;
      const end = text.indexOf(marker, i + 2);
      if (end !== -1 && boundaryOk(text[i - 1], text[end + 2])) {
        flush(); nodes.push({ type: "strong", children: parseInline(text.slice(i + 2, end)) }); i = end + 2; continue;
      }
    }
    // emphasis *...* or _..._
    if (c === "*" || c === "_") {
      const end = text.indexOf(c, i + 1);
      if (end > i + 1 && boundaryOk(text[i - 1], text[end + 1])) {
        flush(); nodes.push({ type: "em", children: parseInline(text.slice(i + 1, end)) }); i = end + 1; continue;
      }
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
