// Unit tests for public/md.js — the tiny Markdown parser used to render notes.
// (Converted from node:test to vitest so `npm test` is a single command.)

import { describe, it, expect } from "vitest";
// @ts-expect-error — md.js is plain browser JavaScript with no type declarations.
import { sanitizeHref, parseInline, parseMarkdown } from "../public/md.js";

describe("sanitizeHref", () => {
  it("allows http/https/mailto and relative links", () => {
    expect(sanitizeHref("https://example.com")).toBe("https://example.com");
    expect(sanitizeHref("http://example.com")).toBe("http://example.com");
    expect(sanitizeHref("mailto:a@b.com")).toBe("mailto:a@b.com");
    expect(sanitizeHref("/folder/x")).toBe("/folder/x");
  });

  it("rejects dangerous protocols", () => {
    expect(sanitizeHref("javascript:alert(1)")).toBe(null);
    expect(sanitizeHref("data:text/html,<script>")).toBe(null);
    expect(sanitizeHref("vbscript:msgbox")).toBe(null);
    expect(sanitizeHref(123)).toBe(null);
  });
});

describe("parseInline", () => {
  it("handles bold, italic, code and links", () => {
    expect(parseInline("a **b** c")).toEqual([
      { type: "text", value: "a " },
      { type: "strong", children: [{ type: "text", value: "b" }] },
      { type: "text", value: " c" },
    ]);
    expect(parseInline("`x`")).toEqual([{ type: "code", value: "x" }]);
    expect(parseInline("[t](https://e.com)")).toEqual([
      { type: "link", href: "https://e.com", children: [{ type: "text", value: "t" }] },
    ]);
  });

  it("keeps intraword underscores literal but still emphasises _word_ and a*b*c", () => {
    expect(parseInline("snake_case_name")).toEqual([{ type: "text", value: "snake_case_name" }]);
    expect(parseInline("a_b_c")).toEqual([{ type: "text", value: "a_b_c" }]);
    expect(parseInline("an _italic_ word")).toEqual([
      { type: "text", value: "an " },
      { type: "em", children: [{ type: "text", value: "italic" }] },
      { type: "text", value: " word" },
    ]);
    expect(parseInline("a*b*c")).toEqual([
      { type: "text", value: "a" },
      { type: "em", children: [{ type: "text", value: "b" }] },
      { type: "text", value: "c" },
    ]);
  });
});

describe("parseMarkdown", () => {
  it("handles headings, fenced code and lists", () => {
    const blocks = parseMarkdown("# Title\n\n```js\nconst a=1;\n```\n\n- one\n- two");
    expect(blocks[0].type).toBe("heading");
    expect(blocks[0].level).toBe(1);
    expect(blocks[1]).toEqual({ type: "code", lang: "js", text: "const a=1;" });
    expect(blocks[2].type).toBe("list");
    expect(blocks[2].ordered).toBe(false);
    expect(blocks[2].items).toHaveLength(2);
  });

  it("treats raw HTML in a note as literal text, never markup", () => {
    const blocks = parseMarkdown("<script>alert(1)</script>");
    expect(blocks[0].type).toBe("paragraph");
    expect(blocks[0].children).toEqual([
      { type: "text", value: "<script>alert(1)</script>" },
    ]);
  });

  it("parses a javascript: link but sanitizes the href to null", () => {
    const blocks = parseMarkdown("[click](javascript:alert(1))");
    const link = blocks[0].children.find((n: { type: string }) => n.type === "link");
    expect(link).toBeTruthy();
    expect(sanitizeHref(link.href)).toBe(null);
  });
});
