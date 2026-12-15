import "./check-node.mjs";
/**
 * Raster app icons for the PWA manifest, written with no image dependency.
 *
 * The mark is defined once here in 512-unit space and matches public/icon.svg.
 * Android installability and a future TWA wrapper need truthful PNG sizes, and an
 * installed launcher icon cannot be an SVG — so the geometry is rasterised here
 * with 4x supersampling and encoded as an 8-bit RGBA PNG.
 *
 * Run: node scripts/make-icons.mjs   (output: public/icons/)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public", "icons");

const INK = [0x12, 0x17, 0x1a];
const LIME = [0xcb, 0xf5, 0x46];
const LIVE = [0xff, 0x5a, 0x1f];

const WHEEL = { cx: 256, cy: 268, r: 126, band: 14 };
const SPOKES = [
  [256, 268, 256, 142],
  [256, 268, 365, 331],
  [256, 268, 147, 331],
];
const SPOKE_HALF = 8;
const HUB = { cx: 256, cy: 268, r: 34 };
const MARKER = { cx: 256, cy: 142, r: 44 };
const MARKER_HOLE = { cx: 256, cy: 142, r: 16 };

function sdRoundRect(x, y, w, h, r) {
  const qx = Math.abs(x - w / 2) - (w / 2 - r);
  const qy = Math.abs(y - h / 2) - (h / 2 - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, [ax, ay, bx, by]) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy || 1;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

const inCircle = (x, y, c, r) => Math.hypot(x - c.cx, y - c.cy) <= r;

/** Topmost mark colour for one point in 512 space, or null where nothing is drawn. */
function mark(x, y) {
  if (inCircle(x, y, MARKER_HOLE, MARKER_HOLE.r)) return INK;
  if (inCircle(x, y, MARKER, MARKER.r)) return LIVE;
  if (inCircle(x, y, HUB, HUB.r)) return LIME;
  if (Math.abs(Math.hypot(x - WHEEL.cx, y - WHEEL.cy) - WHEEL.r) <= WHEEL.band) return LIME;
  if (SPOKES.some((segment) => sdSegment(x, y, segment) <= SPOKE_HALF)) return LIME;
  return null;
}

const SAMPLES = 4;

function render(size, { bleed }) {
  // A maskable icon must survive an arbitrary platform mask, so the mark is
  // shrunk into the central 80% and the ink tile fills the whole square. The
  // non-maskable variant keeps the rounded corners and a transparent outside.
  const scale = bleed ? 0.8 : 1;
  const rgba = Buffer.alloc(size * size * 4);
  const step = 512 / size;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const vx = (px + (sx + 0.5) / SAMPLES) * step;
          const vy = (py + (sy + 0.5) / SAMPLES) * step;
          const color =
            mark((vx - 256) / scale + 256, (vy - 256) / scale + 256) ??
            (bleed || sdRoundRect(vx, vy, 512, 512, 116) <= 0 ? INK : null);
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            a += 255;
          }
        }
      }
      const divisor = SAMPLES * SAMPLES;
      const alpha = a / divisor;
      const at = (py * size + px) * 4;
      if (alpha === 0) {
        rgba[at + 3] = 0;
        continue;
      }
      // Un-premultiply so the average colour is the drawn colour, not a dark one.
      rgba[at] = Math.round(r / divisor / (alpha / 255));
      rgba[at + 1] = Math.round(g / divisor / (alpha / 255));
      rgba[at + 2] = Math.round(b / divisor / (alpha / 255));
      rgba[at + 3] = Math.round(alpha);
    }
  }
  return rgba;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // truecolour + alpha
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(outDir, { recursive: true });
const targets = [
  ["icon-192.png", 192, { bleed: false }],
  ["icon-512.png", 512, { bleed: false }],
  ["icon-192-maskable.png", 192, { bleed: true }],
  ["icon-512-maskable.png", 512, { bleed: true }],
  ["apple-touch-icon.png", 180, { bleed: true }],
];

for (const [name, size, options] of targets) {
  const png = encodePng(size, render(size, options));
  writeFileSync(join(outDir, name), png);
  console.log(`${name} ${size}x${size} ${(png.length / 1024).toFixed(1)} kB`);
}
