// PWA ikonok generálása függőség nélkül (PNG kódolás zlib-bel).
// Futtatás: node scripts/gen-icons.mjs  →  public/icons/*.png
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const OUT = path.resolve('public/icons');
fs.mkdirSync(OUT, { recursive: true });

const BG_TOP = [37, 99, 235]; // #2563eb
const BG_BOTTOM = [29, 64, 175]; // #1d40af
// lépcső-sokszög a 32×32-es logóból
const STAIRS = [[6, 25], [12, 25], [12, 19], [18, 19], [18, 13], [24, 13], [24, 7], [26, 7], [26, 27], [6, 27]];

function inside(x, y, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function roundedInside(x, y, size, r) {
  const cx = Math.min(Math.max(x, r), size - r), cy = Math.min(Math.max(y, r), size - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** size: pixel; maskable: teljes kitöltés + biztonsági zóna; radius: lekerekítés aránya */
function render(size, { maskable = false, radius = 0.22 } = {}) {
  const px = Buffer.alloc(size * size * 4);
  const scale = maskable ? 0.62 : 0.8; // a logó mekkora részt foglal (maskable: 80%-os biztonsági kör)
  const off = (1 - scale) / 2;
  const SS = 4; // élsimítás
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bgCov = 0, fgCov = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const fx = x + (sx + 0.5) / SS, fy = y + (sy + 0.5) / SS;
          const inBg = maskable || roundedInside(fx, fy, size, size * radius);
          if (!inBg) continue;
          bgCov++;
          // logó-koordináta (0..32)
          const lx = ((fx / size - off) / scale) * 32 + 0.5, ly = ((fy / size - off) / scale) * 32 + 1;
          if (inside(lx, ly, STAIRS)) fgCov++;
        }
      }
      const n = SS * SS, i = (y * size + x) * 4;
      const t = y / size;
      const bg = BG_TOP.map((c, k) => Math.round(c + (BG_BOTTOM[k] - c) * t));
      const a = bgCov / n, f = bgCov ? fgCov / bgCov : 0;
      px[i] = Math.round(bg[0] + (255 - bg[0]) * f);
      px[i + 1] = Math.round(bg[1] + (255 - bg[1]) * f);
      px[i + 2] = Math.round(bg[2] + (255 - bg[2]) * f);
      px[i + 3] = Math.round(a * 255);
    }
  }
  return png(size, size, px);
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const files = {
  'icon-192.png': render(192),
  'icon-512.png': render(512),
  'maskable-192.png': render(192, { maskable: true }),
  'maskable-512.png': render(512, { maskable: true }),
  'apple-touch-icon.png': render(180, { maskable: true }), // iOS maga kerekíti
  'favicon-32.png': render(32, { radius: 0.2 }),
};
for (const [name, buf] of Object.entries(files)) {
  fs.writeFileSync(path.join(OUT, name), buf);
  console.log(name, buf.length, 'bytes');
}
