// Unit tests for src/zip.ts — the hand-rolled streaming ZIP writer.
//
// Byte-level format code is exactly the kind that breaks silently, so rather
// than trusting it we parse the archive back: walk the central directory,
// re-read each entry from its local header, and check the CRC-32 we compute
// over the extracted bytes matches the one recorded in the archive.

import { env } from "cloudflare:test";
import { describe, it, expect, beforeAll } from "vitest";
import { zipResponse } from "../src/zip";

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

function crc32(buf: Uint8Array): number {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

type ParsedEntry = { name: string; data: Uint8Array; crc: number; crcOk: boolean };

/** Minimal ZIP reader: enough to prove the archive is well-formed. */
function parseZip(bytes: Uint8Array): ParsedEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();

  // The end-of-central-directory record is the last 22 bytes (no comment).
  const eocd = bytes.length - 22;
  expect(view.getUint32(eocd, true)).toBe(EOCD_SIG);
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true); // central directory offset

  const out: ParsedEntry[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(p, true)).toBe(CENTRAL_SIG);
    const crc = view.getUint32(p + 16, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen;

    // Follow the pointer back to the local header and extract the bytes.
    expect(view.getUint32(localOffset, true)).toBe(LOCAL_SIG);
    expect(view.getUint16(localOffset + 8, true)).toBe(0); // method = store
    expect(view.getUint16(localOffset + 6, true) & 0x0800).toBe(0x0800); // UTF-8 flag
    const localNameLen = view.getUint16(localOffset + 26, true);
    const extraLen = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLen + extraLen;
    const data = bytes.subarray(start, start + size);

    out.push({ name, data, crc, crcOk: crc32(data) === crc });
  }
  return out;
}

async function zipBytes(entries: { name: string; key: string }[], filename = "files") {
  const res = zipResponse(env.BUCKET, entries, filename);
  return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
}

describe("zipResponse", () => {
  beforeAll(async () => {
    await env.BUCKET.put("test/hello.txt", "hello world");
    await env.BUCKET.put("test/second.bin", new Uint8Array([0, 1, 2, 253, 254, 255]));
    // Something big enough to span more than a single chunk.
    await env.BUCKET.put("test/large.txt", "x".repeat(200_000));
  });

  it("produces an archive whose entries extract with matching CRCs", async () => {
    const { bytes } = await zipBytes([
      { name: "hello.txt", key: "test/hello.txt" },
      { name: "second.bin", key: "test/second.bin" },
    ]);

    const entries = parseZip(bytes);
    expect(entries.map((e) => e.name)).toEqual(["hello.txt", "second.bin"]);
    expect(entries.every((e) => e.crcOk)).toBe(true);
    expect(new TextDecoder().decode(entries[0].data)).toBe("hello world");
    expect([...entries[1].data]).toEqual([0, 1, 2, 253, 254, 255]);
  });

  it("preserves binary content of a large file exactly", async () => {
    const { bytes } = await zipBytes([{ name: "large.txt", key: "test/large.txt" }]);
    const [entry] = parseZip(bytes);
    expect(entry.data.length).toBe(200_000);
    expect(entry.crcOk).toBe(true);
  });

  it("skips entries whose blob is missing rather than corrupting the archive", async () => {
    const { bytes } = await zipBytes([
      { name: "hello.txt", key: "test/hello.txt" },
      { name: "ghost.txt", key: "test/does-not-exist" },
    ]);
    const entries = parseZip(bytes);
    expect(entries.map((e) => e.name)).toEqual(["hello.txt"]);
    expect(entries[0].crcOk).toBe(true);
  });

  it("writes a valid, empty archive when nothing matches", async () => {
    const { bytes } = await zipBytes([]);
    expect(parseZip(bytes)).toEqual([]);
    expect(bytes.length).toBe(22); // EOCD only
  });

  it("stores UTF-8 entry names", async () => {
    const { bytes } = await zipBytes([{ name: "Übersicht/報告.txt", key: "test/hello.txt" }]);
    expect(parseZip(bytes)[0].name).toBe("Übersicht/報告.txt");
  });

  it("serves as a zip download with the folder name intact", async () => {
    const { res } = await zipBytes([{ name: "hello.txt", key: "test/hello.txt" }], "Übersicht");
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd).toContain("attachment;");
    // Regression for issue #1: the real name survives in the UTF-8 parameter.
    const utf8 = /filename\*=UTF-8''(\S+)/.exec(cd)![1];
    expect(decodeURIComponent(utf8)).toBe("Übersicht.zip");
  });
});
