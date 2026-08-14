// http.ts — small header-building helpers shared by the routes that hand
// bytes back to the browser (single files, share links, zip downloads).

/**
 * Build an RFC 6266 `Content-Disposition` value with BOTH forms:
 *
 *   filename="report (final).pdf"          ← plain ASCII fallback
 *   filename*=UTF-8''report%20(final).pdf  ← the real, UTF-8 name
 *
 * Plain English: the browser needs to be told what to call the file it's
 * saving. The old-fashioned `filename=` parameter can only carry plain ASCII,
 * so a name with an umlaut or a space used to come out mangled. The starred
 * `filename*=` parameter is the modern one that carries the real name; every
 * current browser prefers it and ignores the fallback. Old browsers do the
 * opposite. Sending both means everyone gets the best name they can handle.
 *
 * The ASCII fallback also strips quotes and backslashes, so a file named
 * `evil".pdf` can't break out of the quoted string and inject a header.
 */
export function contentDisposition(type: "inline" | "attachment", filename: string): string {
  const name = filename || "file";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(name)}`;
}

// encodeURIComponent leaves a handful of characters alone that RFC 5987's
// grammar doesn't allow unescaped in this position, so escape those too.
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*!]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}
