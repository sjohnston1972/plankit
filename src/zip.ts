// zip.ts — a tiny streaming ZIP writer (store method, no compression).
//
// Enough to bundle a folder's files into a .zip on the fly, straight out of R2,
// without holding the whole archive in memory (one file at a time). Standard
// ZIP (no Zip64) — fine for files < 4GB and < 65,535 entries. Most of what
// lands here (images, PDFs, zips) is already compressed, so "store" is a sound
// default and keeps the code dependency-free.

import { contentDisposition } from "./http";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

type Entry = { name: string; key: string };

export function zipResponse(bucket: R2Bucket, entries: Entry[], filename: string): Response {
  const enc = new TextEncoder();
  const FLAG_UTF8 = 0x0800;

  async function* gen(): AsyncGenerator<Uint8Array> {
    const central: { nameBytes: Uint8Array; crc: number; size: number; offset: number }[] = [];
    let offset = 0;

    for (const e of entries) {
      const obj = await bucket.get(e.key);
      if (!obj) continue;
      const data = new Uint8Array(await obj.arrayBuffer());
      const crc = crc32(data);
      const nameBytes = enc.encode(e.name);

      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); // local file header signature
      lh.setUint16(4, 20, true); // version needed
      lh.setUint16(6, FLAG_UTF8, true); // flags (UTF-8 names)
      lh.setUint16(8, 0, true); // method = store
      lh.setUint16(10, 0, true); // mod time
      lh.setUint16(12, 0x21, true); // mod date = 1980-01-01
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true); // compressed size
      lh.setUint32(22, data.length, true); // uncompressed size
      lh.setUint16(26, nameBytes.length, true);
      lh.setUint16(28, 0, true); // extra length

      yield new Uint8Array(lh.buffer);
      yield nameBytes;
      yield data;

      central.push({ nameBytes, crc, size: data.length, offset });
      offset += 30 + nameBytes.length + data.length;
    }

    const cdStart = offset;
    let cdSize = 0;
    for (const c of central) {
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); // central dir header signature
      ch.setUint16(4, 20, true); // version made by
      ch.setUint16(6, 20, true); // version needed
      ch.setUint16(8, FLAG_UTF8, true);
      ch.setUint16(10, 0, true); // method
      ch.setUint16(12, 0, true); // time
      ch.setUint16(14, 0x21, true); // date
      ch.setUint32(16, c.crc, true);
      ch.setUint32(20, c.size, true);
      ch.setUint32(24, c.size, true);
      ch.setUint16(28, c.nameBytes.length, true);
      ch.setUint16(30, 0, true); // extra length
      ch.setUint16(32, 0, true); // comment length
      ch.setUint16(34, 0, true); // disk number start
      ch.setUint16(36, 0, true); // internal attrs
      ch.setUint32(38, 0, true); // external attrs
      ch.setUint32(42, c.offset, true); // local header offset

      const rec = new Uint8Array(46 + c.nameBytes.length);
      rec.set(new Uint8Array(ch.buffer), 0);
      rec.set(c.nameBytes, 46);
      yield rec;
      cdSize += rec.length;
    }

    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true); // end of central dir signature
    eocd.setUint16(4, 0, true); // disk number
    eocd.setUint16(6, 0, true); // disk with central dir
    eocd.setUint16(8, central.length, true); // entries on this disk
    eocd.setUint16(10, central.length, true); // total entries
    eocd.setUint32(12, cdSize, true);
    eocd.setUint32(16, cdStart, true);
    eocd.setUint16(20, 0, true); // comment length
    yield new Uint8Array(eocd.buffer);
  }

  const iterator = gen();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
  });

  const base = filename.trim() || "files";
  return new Response(stream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition("attachment", `${base}.zip`),
    },
  });
}
