/**
 * Generates the sprite-sheet corpus TARGET.md outcome 1 is tested against:
 * ">=10 sheets (grid, ragged, AI-gen, pre-cut, fringed) end to end".
 *
 *   node tools/make-fixtures.mjs [outDir]     # default: test/fixtures
 *
 * Deliberately dependency-free: a minimal PNG encoder (RGBA, no interlace) so
 * the corpus can be regenerated on any machine with node and nothing else.
 * Each sheet is deterministic — a seeded PRNG, no Math.random — so a detection
 * regression shows up as a diff rather than as noise.
 */

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// ── Minimal PNG encoder ───────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

/** @param {{width:number,height:number,data:Uint8Array}} image RGBA, row-major */
function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── Canvas helpers ────────────────────────────────────────────────────────

function createSheet(width, height, background) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = background[0];
    data[i * 4 + 1] = background[1];
    data[i * 4 + 2] = background[2];
    data[i * 4 + 3] = background[3];
  }
  return { width, height, data };
}

function setPixel(sheet, x, y, [r, g, b, a]) {
  if (x < 0 || y < 0 || x >= sheet.width || y >= sheet.height) return;
  const i = (y * sheet.width + x) * 4;
  sheet.data[i] = r;
  sheet.data[i + 1] = g;
  sheet.data[i + 2] = b;
  sheet.data[i + 3] = a;
}

function fillRect(sheet, x, y, w, h, colour) {
  for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) setPixel(sheet, x + dx, y + dy, colour);
}

function fillDisc(sheet, cx, cy, radius, colour) {
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= radius * radius) setPixel(sheet, cx + dx, cy + dy, colour);
    }
  }
}

/** A ring: opaque outline with background showing through the middle. */
function fillRing(sheet, cx, cy, outer, inner, colour, hole) {
  for (let dy = -outer; dy <= outer; dy++) {
    for (let dx = -outer; dx <= outer; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 > outer * outer) continue;
      setPixel(sheet, cx + dx, cy + dy, d2 <= inner * inner ? hole : colour);
    }
  }
}

/** Deterministic PRNG so every regeneration is byte-identical. */
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const PALETTE = [
  [214, 92, 76, 255],
  [96, 168, 214, 255],
  [126, 196, 122, 255],
  [232, 190, 88, 255],
  [168, 122, 206, 255],
  [226, 226, 226, 255],
];

// ── Corpus ────────────────────────────────────────────────────────────────

const SHEETS = {
  /** Even grid of identical frames — the uniform-grid detection path. */
  'grid-uniform.png': () => {
    const sheet = createSheet(256, 192, [24, 26, 32, 255]);
    let n = 0;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 4; col++) {
        const colour = PALETTE[n % PALETTE.length];
        const x = col * 64 + 16;
        const y = row * 64 + 16;
        fillRect(sheet, x, y, 32, 32, colour);
        fillRect(sheet, x + 8, y + 8, 16, 8, [16, 16, 20, 255]);
        n++;
      }
    }
    return sheet;
  },

  /** Ragged layout, wildly different sizes — bbox merge and sort get exercised. */
  'ragged-mixed.png': () => {
    const sheet = createSheet(320, 240, [18, 20, 24, 255]);
    fillDisc(sheet, 48, 48, 28, PALETTE[0]);
    fillRect(sheet, 120, 20, 70, 24, PALETTE[1]);
    fillRect(sheet, 210, 16, 40, 90, PALETTE[2]);
    fillDisc(sheet, 60, 150, 40, PALETTE[3]);
    fillRect(sheet, 140, 120, 24, 24, PALETTE[4]);
    fillRect(sheet, 180, 160, 110, 60, PALETTE[5]);
    return sheet;
  },

  /** Two blobs a few pixels apart — one sprite or two, depending on mergeGap. */
  'close-neighbours.png': () => {
    const sheet = createSheet(160, 96, [20, 22, 28, 255]);
    fillRect(sheet, 20, 24, 40, 48, PALETTE[1]);
    fillRect(sheet, 64, 24, 40, 48, PALETTE[1]); // 4px gap
    fillRect(sheet, 120, 30, 24, 36, PALETTE[0]);
    return sheet;
  },

  /** Rings: background is visible *inside* a closed silhouette. */
  'enclosed-background.png': () => {
    const sheet = createSheet(200, 100, [30, 30, 30, 255]);
    fillRing(sheet, 50, 50, 34, 18, PALETTE[2], [30, 30, 30, 255]);
    fillRing(sheet, 150, 50, 30, 12, PALETTE[4], [30, 30, 30, 255]);
    return sheet;
  },

  /** Near-white background with JPEG-ish speckle — the relaxed-tolerance path. */
  'fringed-white.png': () => {
    const sheet = createSheet(224, 160, [252, 252, 250, 255]);
    const random = rng(1337);
    for (let y = 0; y < sheet.height; y++) {
      for (let x = 0; x < sheet.width; x++) {
        const jitter = Math.round((random() - 0.5) * 10);
        setPixel(sheet, x, y, [250 + jitter, 250 + jitter, 248 + jitter, 255]);
      }
    }
    fillDisc(sheet, 60, 60, 34, PALETTE[0]);
    fillRect(sheet, 130, 40, 60, 70, PALETTE[1]);
    // Anti-aliased halo: colours that sit between sprite and background.
    for (let angle = 0; angle < 360; angle += 2) {
      const rad = (angle * Math.PI) / 180;
      setPixel(sheet, Math.round(60 + Math.cos(rad) * 35), Math.round(60 + Math.sin(rad) * 35), [200, 180, 175, 255]);
    }
    return sheet;
  },

  /** Already transparent — the pipeline must not re-cut a pre-cut sheet. */
  'pre-cut-alpha.png': () => {
    const sheet = createSheet(192, 96, [0, 0, 0, 0]);
    fillDisc(sheet, 40, 48, 30, PALETTE[3]);
    fillRect(sheet, 96, 24, 48, 48, PALETTE[4]);
    return sheet;
  },

  /** Dense sheet: 48 small frames, for grid virtualisation and export volume. */
  'dense-48.png': () => {
    const sheet = createSheet(384, 256, [22, 24, 30, 255]);
    let n = 0;
    for (let row = 0; row < 6; row++) {
      for (let col = 0; col < 8; col++) {
        const colour = PALETTE[n % PALETTE.length];
        fillRect(sheet, col * 48 + 12, row * 42 + 8, 24, 26, colour);
        n++;
      }
    }
    return sheet;
  },

  /** One sprite touching the sheet edge — padding must clamp, not overflow. */
  'edge-touching.png': () => {
    const sheet = createSheet(160, 120, [26, 28, 34, 255]);
    fillRect(sheet, 0, 0, 40, 40, PALETTE[0]);
    fillRect(sheet, 120, 80, 40, 40, PALETTE[2]);
    fillDisc(sheet, 80, 60, 20, PALETTE[5]);
    return sheet;
  },

  /** Thin 1-2px strokes — erosion passes must not eat them entirely. */
  'thin-strokes.png': () => {
    const sheet = createSheet(180, 120, [20, 20, 26, 255]);
    for (let i = 0; i < 5; i++) fillRect(sheet, 20 + i * 30, 20, 2, 80, PALETTE[i % PALETTE.length]);
    fillRect(sheet, 20, 20, 122, 2, PALETTE[5]);
    return sheet;
  },

  /** A single sprite, no neighbours — the smallest useful sheet. */
  'single-sprite.png': () => {
    const sheet = createSheet(96, 96, [28, 24, 24, 255]);
    fillDisc(sheet, 48, 48, 34, PALETTE[1]);
    fillRect(sheet, 36, 36, 10, 10, [12, 12, 16, 255]);
    fillRect(sheet, 54, 36, 10, 10, [12, 12, 16, 255]);
    return sheet;
  },

  /** Large sheet for the responsiveness baseline (not the full 4096 stress). */
  'large-1024.png': () => {
    const sheet = createSheet(1024, 1024, [16, 18, 22, 255]);
    const random = rng(4242);
    for (let i = 0; i < 64; i++) {
      const x = Math.floor(random() * 960) + 16;
      const y = Math.floor(random() * 960) + 16;
      const size = 24 + Math.floor(random() * 48);
      const colour = PALETTE[i % PALETTE.length];
      if (i % 2 === 0) fillRect(sheet, x, y, size, size, colour);
      else fillDisc(sheet, x, y, Math.floor(size / 2), colour);
    }
    return sheet;
  },
};

const outDir = path.resolve(process.argv[2] ?? 'test/fixtures');
mkdirSync(outDir, { recursive: true });

let total = 0;
for (const [name, build] of Object.entries(SHEETS)) {
  const png = encodePng(build());
  writeFileSync(path.join(outDir, name), png);
  console.log(`${name.padEnd(24)} ${String(png.length).padStart(8)} bytes`);
  total++;
}
console.log(`\n${total} fixture sheets written to ${outDir}`);
