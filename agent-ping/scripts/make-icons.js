import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '..', 'public');

/* --------------------------------------------------------------- PNG writer */

const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------------ drawing */

const mix = (a, b, t) => a + (b - a) * t;

function roundedSquareAlpha(x, y, size, radius) {
  const inset = size * 0.045;
  const min = inset;
  const max = size - inset;
  const r = radius;
  const cx = Math.min(Math.max(x, min + r), max - r);
  const cy = Math.min(Math.max(y, min + r), max - r);
  const dx = x - cx;
  const dy = y - cy;
  const inside = x >= min && x <= max && y >= min && y <= max;
  if (!inside) return 0;
  const dist = Math.hypot(dx, dy);
  return dist <= r ? 1 : 0;
}

/** Signal "ping" motif: centre dot + three arcs opening to the top-right. */
function arcAlpha(x, y, size, { radius, thickness, from, to }) {
  const cx = size * 0.42;
  const cy = size * 0.58;
  const dx = x - cx;
  const dy = y - cy;
  const dist = Math.hypot(dx, dy);
  const band = Math.abs(dist - radius * size);
  if (band > thickness * size) return 0;
  const angle = Math.atan2(-dy, dx); // 0 = right, PI/2 = up
  const norm = ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  const inRange = norm >= from && norm <= to;
  if (!inRange) return 0;
  // soften the ends of the arc so it does not look chopped
  const fade = Math.min(
    Math.min(Math.abs(norm - from), Math.abs(norm - to)) / 0.06,
    1
  );
  return Math.min(1, (1 - band / (thickness * size)) * 1.6) * fade;
}

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const supersample = 3;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < supersample; sy += 1) {
        for (let sx = 0; sx < supersample; sx += 1) {
          const px = x + (sx + 0.5) / supersample;
          const py = y + (sy + 0.5) / supersample;
          const bgA = roundedSquareAlpha(px, py, size, size * 0.235);
          if (!bgA) continue;

          // gradient background: violet (top-left) → cyan (bottom-right)
          const t = (px / size) * 0.6 + (py / size) * 0.4;
          let cr = mix(139, 34, t);
          let cg = mix(92, 211, t);
          let cb = mix(246, 238, t);

          // glyph
          const dot = Math.hypot(px - size * 0.42, py - size * 0.58) < size * 0.075 ? 1 : 0;
          const inner = arcAlpha(px, py, size, {
            radius: 0.2, thickness: 0.038, from: -Math.PI * 0.25, to: Math.PI * 0.25,
          });
          const mid = arcAlpha(px, py, size, {
            radius: 0.32, thickness: 0.036, from: -Math.PI * 0.28, to: Math.PI * 0.28,
          });
          const outer = arcAlpha(px, py, size, {
            radius: 0.44, thickness: 0.032, from: -Math.PI * 0.31, to: Math.PI * 0.31,
          });
          const glyph = Math.min(1, dot + inner + mid + outer);
          if (glyph > 0) {
            cr = mix(cr, 255, glyph);
            cg = mix(cg, 255, glyph);
            cb = mix(cb, 255, glyph);
          }

          r += cr;
          g += cg;
          b += cb;
          a += bgA;
        }
      }
      const samples = supersample * supersample;
      const idx = (y * size + x) * 4;
      const alpha = a / samples;
      rgba[idx] = Math.round(alpha ? r / samples / (alpha || 1) * alpha : 0) || 0;
      // premultiplied-ish: store straight colour, weighted by coverage
      rgba[idx] = Math.round(alpha ? (r / a) : 0);
      rgba[idx + 1] = Math.round(alpha ? g / a : 0);
      rgba[idx + 2] = Math.round(alpha ? b / a : 0);
      rgba[idx + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

for (const size of [192, 512]) {
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, render(size));
  console.log(`wrote ${file}`);
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="Agent Ping">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#8b5cf6"/>
      <stop offset="1" stop-color="#22d3ee"/>
    </linearGradient>
  </defs>
  <rect x="23" y="23" width="466" height="466" rx="120" fill="url(#g)"/>
  <circle cx="215" cy="297" r="38" fill="#fff"/>
  <g fill="none" stroke="#fff" stroke-linecap="round">
    <path d="M215 195 A102 102 0 0 1 317 297" stroke-width="19"/>
    <path d="M215 134 A163 163 0 0 1 378 297" stroke-width="17"/>
    <path d="M215 73 A224 224 0 0 1 439 297" stroke-width="15"/>
  </g>
</svg>
`;
fs.writeFileSync(path.join(outDir, 'icon.svg'), svg);
console.log('wrote icon.svg');
