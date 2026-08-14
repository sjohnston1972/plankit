// Unit tests for src/http.ts — the Content-Disposition header builder.
// This is the regression test for the mangled-filename bug (issue #1): a file
// called "my report (final).pdf" must download under exactly that name.

import { describe, it, expect } from "vitest";
import { contentDisposition } from "../src/http";

// Pull the two parameters back out of the header for readable assertions.
function parse(header: string) {
  const ascii = /filename="([^"]*)"/.exec(header)?.[1];
  const utf8 = /filename\*=UTF-8''(\S+)/.exec(header)?.[1];
  return { ascii, utf8, decoded: utf8 ? decodeURIComponent(utf8) : undefined };
}

describe("contentDisposition", () => {
  it("emits both the ASCII fallback and the UTF-8 form", () => {
    const header = contentDisposition("attachment", "notes.txt");
    expect(header.startsWith("attachment; ")).toBe(true);
    expect(parse(header)).toMatchObject({ ascii: "notes.txt", decoded: "notes.txt" });
  });

  it("keeps spaces and parentheses intact rather than percent-encoding them", () => {
    const header = contentDisposition("attachment", "my report (final).pdf");
    const { ascii, decoded } = parse(header);
    // The visible fallback must NOT be percent-encoded — that was the bug.
    expect(ascii).toBe("my report (final).pdf");
    expect(ascii).not.toContain("%20");
    expect(decoded).toBe("my report (final).pdf");
  });

  it("round-trips non-ASCII filenames through the UTF-8 parameter", () => {
    const header = contentDisposition("attachment", "Übersicht Straße.pdf");
    const { ascii, decoded } = parse(header);
    expect(decoded).toBe("Übersicht Straße.pdf");
    // The fallback can only carry ASCII, so those characters become "_".
    expect(ascii).toBe("_bersicht Stra_e.pdf");
  });

  it("handles CJK filenames", () => {
    const { decoded } = parse(contentDisposition("attachment", "報告書.pdf"));
    expect(decoded).toBe("報告書.pdf");
  });

  it("cannot be broken out of by a quote or backslash in the name", () => {
    const header = contentDisposition("attachment", 'evil".pdf');
    // Exactly one quoted section: the injected quote did not close it early.
    expect(header.match(/"/g)).toHaveLength(2);
    expect(parse(header).ascii).toBe("evil_.pdf");
    expect(parse(contentDisposition("attachment", 'a\\b"c.txt')).ascii).toBe("a_b_c.txt");
  });

  it("strips control characters and newlines, so no header can be injected", () => {
    const header = contentDisposition("attachment", "a\r\nX-Evil: yes.txt");
    expect(header).not.toContain("\n");
    expect(header).not.toContain("\r");
    expect(parse(header).ascii).toBe("a__X-Evil: yes.txt");
  });

  it("escapes the characters RFC 5987 disallows in the starred parameter", () => {
    const { utf8 } = parse(contentDisposition("attachment", "a'b(c)d*e!f.txt"));
    for (const ch of ["'", "(", ")", "*", "!"]) expect(utf8).not.toContain(ch);
  });

  it("supports inline as well as attachment", () => {
    expect(contentDisposition("inline", "photo.jpg").startsWith("inline; ")).toBe(true);
  });

  it("falls back to a generic name when there isn't one", () => {
    expect(parse(contentDisposition("attachment", "")).ascii).toBe("file");
  });
});
