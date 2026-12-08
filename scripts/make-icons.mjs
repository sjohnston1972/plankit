// scripts/make-icons.mjs — generate plank-it app icons with no dependencies.
// A drawer front on a full-bleed peat background (so it works as a maskable
// icon): a brass label holder with a paper label in it, and a brass pull,
// echoing the folder cards in the app. Writes public/icon-192/512.png.

import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

// Shapes in 0..1 units, painted in order (later ones on top). All sit inside
// the central safe zone that Android keeps when it crops a maskable icon.
const PEAT = [0x16, 0x13, 0x0e];
const BRASS = [0xd6, 0xa3, 0x44];
const PAPER = [0xec, 0xe3, 0xcf];
const SHAPES = [
  { x0: 0.24, y0: 0.33, x1: 0.76, y1: 0.53, r: 0.03, col: BRASS },  // label holder
  { x0: 0.275, y0: 0.365, x1: 0.725, y1: 0.495, r: 0.012, col: PAPER }, // label card
  { x0: 0.38, y0: 0.62, x1: 0.62, y1: 0.67, r: 0.025, col: BRASS },  // pull
];

function inRoundRect(u, v, s) {
  if (u < s.x0 || u > s.x1 || v < s.y0 || v > s.y1) return false;
  const cx = Math.min(Math.max(u, s.x0 + s.r), s.x1 - s.r);
  const cy = Math.min(Math.max(v, s.y0 + s.r), s.y1 - s.r);
  return (u - cx) ** 2 + (v - cy) ** 2 <= s.r * s.r;
}

function png(size) {
  const W = size, H = size;
  const SS = 4; // 4×4 samples per pixel, for smooth edges

  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0; // filter byte
    for (let x = 0; x < W; x++) {
      const acc = [0, 0, 0];
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = (x + (sx + 0.5) / SS) / W, v = (y + (sy + 0.5) / SS) / H;
          let col = PEAT;
          for (const s of SHAPES) if (inRoundRect(u, v, s)) col = s.col;
          acc[0] += col[0]; acc[1] += col[1]; acc[2] += col[2];
        }
      }
      const o = y * (W * 4 + 1) + 1 + x * 4;
      raw[o] = Math.round(acc[0] / (SS * SS));
      raw[o + 1] = Math.round(acc[1] / (SS * SS));
      raw[o + 2] = Math.round(acc[2] / (SS * SS));
      raw[o + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

writeFileSync("public/icon-192.png", png(192));
writeFileSync("public/icon-512.png", png(512));
console.log("Wrote public/icon-192.png and public/icon-512.png");
