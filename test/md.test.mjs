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

test("intraword underscores stay literal; asterisks and _word_ still emphasise", () => {
  assert.deepEqual(parseInline("snake_case_name"), [{ type: "text", value: "snake_case_name" }]);
  assert.deepEqual(parseInline("a_b_c"), [{ type: "text", value: "a_b_c" }]);
  assert.deepEqual(parseInline("an _italic_ word"), [
    { type: "text", value: "an " },
    { type: "em", children: [{ type: "text", value: "italic" }] },
    { type: "text", value: " word" },
  ]);
  assert.deepEqual(parseInline("a*b*c"), [
    { type: "text", value: "a" },
    { type: "em", children: [{ type: "text", value: "b" }] },
    { type: "text", value: "c" },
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
