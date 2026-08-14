/**
 * Manifest, atlas and archive tests (TARGET.md outcome 1).
 *
 * Runs under `vitest --environment node`: no DOM, so sprite pixels are supplied
 * as `ImageData`-shaped literals, which is exactly the path a Web Worker takes.
 * The `exportArchive` block installs a minimal canvas shim so the real exporter
 * runs unmodified and the assertions read the bytes that would land on disk.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  AtlasTooLargeError,
  MAX_ATLAS_SIDE,
  buildManifest,
  defaultPivot,
  frameGeometry,
  measureTrim,
  packAtlas,
  serialiseManifest,
  type AtlasManifest,
  type BuildManifestInput,
  type ManifestSpriteInput,
} from '../src/core/manifest/build';
import { validateManifest } from '../src/core/manifest/schema';
import { exportArchive } from '../src/core/export/zip';
import { isCancelled, type PixelBuffer } from '../src/core/imageOps';
import {
  DEFAULT_OPTIONS,
  type Rect,
  type SpriteAlternative,
  type SpriteData,
} from '../src/core/contracts';
import { decodePng } from './support/png';

// ── Fixtures ──────────────────────────────────────────────────────────────

const SOURCE_HASH = 'a'.repeat(64);
const SEED_HASH = 'b'.repeat(64);
const SOURCE = { name: 'sheet.png', width: 128, height: 128, hash: SOURCE_HASH };

/** RGBA pixels: fully transparent, with an opaque rectangle painted in. */
function pixels(
  width: number,
  height: number,
  opaque: { x: number; y: number; width: number; height: number } | 'all',
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  const box = opaque === 'all' ? { x: 0, y: 0, width, height } : opaque;
  for (let y = box.y; y < box.y + box.height; y++) {
    for (let x = box.x; x < box.x + box.width; x++) {
      const index = (y * width + x) * 4;
      data[index] = 200;
      data[index + 1] = 40;
      data[index + 2] = 90;
      data[index + 3] = 255;
    }
  }
  return { width, height, data, colorSpace: 'srgb' };
}

function sprite(options: {
  id: string;
  name: string;
  region: { x: number; y: number; width: number; height: number };
  image: ImageData;
  origin?: SpriteData['region']['origin'];
  provenance?: { model: string; prompt: string; sourceHash: string; createdAt: number; generationId?: string };
}): SpriteData {
  const alternative: SpriteAlternative = {
    id: `${options.id}-alt`,
    label: options.provenance ? 'Generated' : 'Original',
    kind: options.provenance ? 'generated' : 'original',
    bitmap: options.image,
    width: options.image.width,
    height: options.image.height,
    createdAt: 1_700_000_000_000,
  };
  if (options.provenance) alternative.provenance = options.provenance;
  return {
    id: options.id,
    name: options.name,
    region: { ...options.region, id: `${options.id}-region`, pixelCount: 16, origin: options.origin ?? 'detected' },
    baselineId: alternative.id,
    alternatives: [alternative],
    activeAlternativeId: alternative.id,
    selected: true,
  };
}

/** A two-sprite sheet: one with transparent margins, one fully opaque. */
function fixtureInput(): BuildManifestInput {
  const entries: ManifestSpriteInput[] = [
    {
      sprite: sprite({
        id: 's1',
        name: 'hero_idle',
        region: { x: 10, y: 20, width: 8, height: 8 },
        image: pixels(8, 8, { x: 2, y: 3, width: 4, height: 4 }),
      }),
      scale: 1,
    },
    {
      sprite: sprite({
        id: 's2',
        name: 'coin',
        region: { x: 40, y: 0, width: 16, height: 16 },
        image: pixels(16, 16, 'all'),
        origin: 'manual',
        provenance: {
          model: 'gpt-image-2',
          prompt: 'clean up the fringe',
          sourceHash: SEED_HASH,
          createdAt: 1_700_000_123_456,
          generationId: 'gen_42',
        },
      }),
      scale: 0.5,
    },
  ];

  return { sprites: entries, source: SOURCE, options: DEFAULT_OPTIONS };
}

function first<T>(values: T[]): T {
  const value = values[0];
  if (value === undefined) throw new Error('expected a non-empty array');
  return value;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asMutable(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function errorText(result: ReturnType<typeof validateManifest>): string {
  return result.valid ? '' : result.errors.join(' | ');
}

// ── Canvas shim ───────────────────────────────────────────────────────────
//
// `exportArchive` is browser code: canvases in, PNG Blob out. jsdom does not
// implement `getContext('2d')` or `toBlob`, so rather than test a stand-in for
// the exporter, this installs the smallest surface the exporter actually uses
// and lets the real module run unmodified. PNGs are genuinely encoded, so the
// assertions below read the bytes that would land on a user's disk.

class ShimImageData {
  constructor(
    readonly data: Uint8ClampedArray,
    readonly width: number,
    readonly height: number,
  ) {}
}

class ShimContext {
  imageSmoothingEnabled = true;
  constructor(private readonly canvas: ShimCanvas) {}

  getImageData(x: number, y: number, width: number, height: number): ShimImageData {
    const out = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const from = ((y + row) * this.canvas.width + x) * 4;
      out.set(this.canvas.pixels.subarray(from, from + width * 4), row * width * 4);
    }
    return new ShimImageData(out, width, height);
  }

  createImageData(width: number, height: number): ShimImageData {
    return new ShimImageData(new Uint8ClampedArray(width * height * 4), width, height);
  }

  putImageData(image: ShimImageData, dx: number, dy: number): void {
    for (let row = 0; row < image.height; row++) {
      const to = ((dy + row) * this.canvas.width + dx) * 4;
      this.canvas.pixels.set(image.data.subarray(row * image.width * 4, (row + 1) * image.width * 4), to);
    }
  }

  /** Nearest-neighbour blit — the only sampling the exporter ever asks for. */
  drawImage(source: ShimCanvas, dx: number, dy: number, dw: number, dh: number): void {
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(source.height - 1, Math.floor((y * source.height) / dh));
      for (let x = 0; x < dw; x++) {
        const sx = Math.min(source.width - 1, Math.floor((x * source.width) / dw));
        const from = (sy * source.width + sx) * 4;
        const to = ((dy + y) * this.canvas.width + dx + x) * 4;
        this.canvas.pixels.set(source.pixels.subarray(from, from + 4), to);
      }
    }
  }
}

class ShimCanvas {
  width = 0;
  height = 0;
  private buffer = new Uint8ClampedArray(0);

  get pixels(): Uint8ClampedArray {
    const needed = this.width * this.height * 4;
    if (this.buffer.length !== needed) this.buffer = new Uint8ClampedArray(needed);
    return this.buffer;
  }

  getContext(kind: '2d'): ShimContext | null {
    return kind === '2d' ? new ShimContext(this) : null;
  }

  toBlob(callback: (blob: Blob | null) => void, type: string): void {
    // Copied into a plain Uint8Array: a node Buffer may sit on a SharedArrayBuffer
    // as far as the type system is concerned, which `BlobPart` does not accept.
    const png = new Uint8Array(encodePng(this.width, this.height, this.pixels));
    callback(new Blob([png], { type }));
  }
}

function defineGlobal(name: string, value: unknown): void {
  (globalThis as unknown as Record<string, unknown>)[name] = value;
}

function installCanvasShim(): void {
  defineGlobal('HTMLCanvasElement', ShimCanvas);
  defineGlobal('ImageData', ShimImageData);
  defineGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`shim only makes canvases, not <${tag}>`);
      return new ShimCanvas();
    },
  });
}

/** A canvas with one opaque rectangle painted on transparency. */
function shimCanvas(
  width: number,
  height: number,
  colour: [number, number, number],
  opaque: { x: number; y: number; width: number; height: number } | 'all' = 'all',
): ShimCanvas {
  const canvas = new ShimCanvas();
  canvas.width = width;
  canvas.height = height;
  const data = canvas.pixels;
  const box = opaque === 'all' ? { x: 0, y: 0, width, height } : opaque;
  for (let y = box.y; y < box.y + box.height; y++) {
    for (let x = box.x; x < box.x + box.width; x++) {
      const i = (y * width + x) * 4;
      data[i] = colour[0];
      data[i + 1] = colour[1];
      data[i + 2] = colour[2];
      data[i + 3] = 255;
    }
  }
  return canvas;
}

function canvasSprite(
  id: string,
  name: string,
  region: { x: number; y: number; width: number; height: number },
  colour: [number, number, number],
  opaque: { x: number; y: number; width: number; height: number } | 'all' = 'all',
): SpriteData {
  const canvas = shimCanvas(region.width, region.height, colour, opaque);
  const alternative: SpriteAlternative = {
    id: `${id}-alt`,
    label: 'Original',
    kind: 'original',
    bitmap: canvas as unknown as ImageBitmapSource,
    width: canvas.width,
    height: canvas.height,
    createdAt: 1_700_000_000_000,
  };
  return {
    id,
    name,
    region: { ...region, id: `${id}-region`, pixelCount: region.width * region.height, origin: 'detected' },
    baselineId: alternative.id,
    alternatives: [alternative],
    activeAlternativeId: alternative.id,
    selected: true,
  };
}

// ── PNG codec (test-side, so archive assertions read real bytes) ──────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** RGBA, 8-bit, no interlace, filter 0 on every row. */
function encodePng(width: number, height: number, rgba: Uint8ClampedArray): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngSize(bytes: Buffer): { width: number; height: number } {
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** Decode one pixel, so a test can prove which sprite's pixels landed where. */
function pngPixel(bytes: Buffer, x: number, y: number): [number, number, number, number] {
  const { width } = pngSize(bytes);
  const idat: Buffer[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') idat.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const start = y * (width * 4 + 1) + 1 + x * 4;
  return [raw[start] ?? 0, raw[start + 1] ?? 0, raw[start + 2] ?? 0, raw[start + 3] ?? 0];
}

// ── Archive helpers ───────────────────────────────────────────────────────

async function readArchive(blob: Blob): Promise<JSZip> {
  return JSZip.loadAsync(Buffer.from(await blob.arrayBuffer()));
}

function archiveEntries(zip: JSZip): string[] {
  return Object.keys(zip.files)
    .filter((name) => !zip.files[name]?.dir)
    .sort();
}

async function entryBytes(zip: JSZip, name: string): Promise<Buffer> {
  const file = zip.file(name);
  if (!file) throw new Error(`archive has no entry "${name}"`);
  return Buffer.from(await file.async('uint8array'));
}

// ── Atlas tampering ───────────────────────────────────────────────────────
//
// A verification that has never failed is not a verification. These forge the
// two ways an atlas can be wrong while every number in the manifest stays
// true — the right rectangle holding the wrong sprite, and the right sprite
// blitted a pixel off — which is precisely the class of defect a check on the
// standalone PNG's header cannot see.

function readBlock(image: PixelBuffer, rect: Rect): Uint8ClampedArray {
  const block = new Uint8ClampedArray(rect.width * rect.height * 4);
  for (let y = 0; y < rect.height; y++) {
    const from = ((rect.y + y) * image.width + rect.x) * 4;
    block.set(image.data.subarray(from, from + rect.width * 4), y * rect.width * 4);
  }
  return block;
}

function writeBlock(image: PixelBuffer, rect: Rect, block: Uint8ClampedArray): void {
  for (let y = 0; y < rect.height; y++) {
    const to = ((rect.y + y) * image.width + rect.x) * 4;
    image.data.set(block.subarray(y * rect.width * 4, (y + 1) * rect.width * 4), to);
  }
}

/** Decode `atlas.png`, let `tamper` move its pixels, and write the archive back. */
async function tamperAtlas(zip: JSZip, tamper: (atlas: PixelBuffer) => void): Promise<Buffer> {
  const atlas = decodePng(await entryBytes(zip, 'atlas.png'));
  tamper(atlas);
  zip.file('atlas.png', encodePng(atlas.width, atlas.height, atlas.data));
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** Run the published adapter over an archive; returns its report and exit code. */
function runAdapter(bytes: Buffer): { code: number; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sprite-adapter-'));
  const archive = join(dir, 'export.zip');
  writeFileSync(archive, bytes);
  try {
    const output = execFileSync(process.execPath, ['tools/reference-adapter.mjs', archive], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    return { code: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failure.status ?? -1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe('buildManifest', () => {
  it('produces a manifest that validates against the published schema', async () => {
    const manifest = await buildManifest(fixtureInput());
    const result = validateManifest(manifest);
    expect(errorText(result)).toBe('');
    expect(result.valid).toBe(true);
    expect(manifest.schema).toBe('sprite-segmenter/manifest');
    expect(manifest.version).toBe(2);
  });

  it('addresses the atlas, and keeps the source-sheet region as sourceFrame', async () => {
    const manifest = await buildManifest(fixtureInput());
    const frame = first(manifest.frames);

    expect(manifest.atlas).toEqual({ file: 'atlas.png', width: 8, height: 16 });
    expect(frame.name).toBe('hero_idle');
    expect(frame.file).toBe('sprites/hero_idle.png');
    // Packed second (it is the shorter box), on the shelf below the 8x8 coin.
    expect(frame.frame).toEqual({ x: 0, y: 9, width: 4, height: 4 });
    expect(frame.sourceFrame).toEqual({ x: 10, y: 20, width: 8, height: 8 });
    expect(frame.sourceHash).toBe(SOURCE_HASH);
    expect(frame.origin).toBe('detected');
    expect(frame.rotated).toBe(false);
  });

  it('emits the trim triple for a sprite with transparent margins', async () => {
    const frame = first((await buildManifest(fixtureInput())).frames);

    // Opaque block is x 2..5, y 3..6 of an 8x8 crop.
    expect(frame.trimmed).toBe(true);
    expect(frame.sourceSize).toEqual({ width: 8, height: 8 });
    expect(frame.spriteSourceSize).toEqual({ x: 2, y: 3, width: 4, height: 4 });
    // The atlas rectangle is the TRIMMED size, not the original.
    expect(frame.frame.width).toBe(frame.spriteSourceSize.width);
    expect(frame.frame.height).toBe(frame.spriteSourceSize.height);
    // Bottom centre of the content, normalised over the untrimmed sprite:
    // x = (2 + 4/2) / 8, y = (3 + 4) / 8.
    expect(frame.pivot).toEqual({ x: 0.5, y: 0.875 });
  });

  it('reports trimmed:false and a full-cover box when nothing is transparent', async () => {
    const frame = (await buildManifest(fixtureInput())).frames[1];
    expect(frame?.trimmed).toBe(false);
    expect(frame?.sourceSize).toEqual({ width: 8, height: 8 });
    expect(frame?.spriteSourceSize).toEqual({ x: 0, y: 0, width: 8, height: 8 });
    expect(frame?.pivot).toEqual({ x: 0.5, y: 1 });
    // 16x16 crop exported at 0.5.
    expect(frame?.scale).toBe(0.5);
  });

  it('carries generation provenance through from the exported alternative', async () => {
    const manifest = await buildManifest(fixtureInput());
    expect(first(manifest.frames).provenance).toBeUndefined();
    expect(manifest.frames[1]?.provenance).toEqual({
      model: 'gpt-image-2',
      prompt: 'clean up the fringe',
      sourceHash: SEED_HASH,
      createdAt: 1_700_000_123_456,
      generationId: 'gen_42',
    });
  });

  it('sanitises and de-duplicates archive paths so no frame overwrites another', async () => {
    const input = fixtureInput();
    input.sprites = [
      ...input.sprites,
      {
        sprite: sprite({
          id: 's3',
          name: 'hero idle',
          region: { x: 60, y: 0, width: 8, height: 8 },
          image: pixels(8, 8, 'all'),
        }),
      },
      {
        sprite: sprite({
          id: 's4',
          name: 'hero/idle',
          region: { x: 70, y: 0, width: 8, height: 8 },
          image: pixels(8, 8, 'all'),
        }),
      },
    ];

    const manifest = await buildManifest(input);
    const files = manifest.frames.map((frame) => frame.file);
    expect(files).toEqual([
      'sprites/hero_idle.png',
      'sprites/coin.png',
      'sprites/hero_idle_2.png',
      'sprites/hero_idle_3.png',
    ]);
    expect(new Set(files).size).toBe(files.length);
    expect(validateManifest(manifest).valid).toBe(true);
  });

  it('accepts bare sprites with one shared scale, as the export button passes them', async () => {
    const base = fixtureInput();
    const manifest = await buildManifest({
      source: base.source,
      options: base.options,
      sprites: base.sprites.map((entry) => ('sprite' in entry ? entry.sprite : entry)),
      scale: 2,
    });

    expect(validateManifest(manifest).valid).toBe(true);
    expect(manifest.frames.map((frame) => frame.scale)).toEqual([2, 2]);
    expect(manifest.frames.map((frame) => frame.sourceSize)).toEqual([
      { width: 16, height: 16 },
      { width: 32, height: 32 },
    ]);
    // Trim is measured on the unscaled grid, so scaling does not move the pivot.
    expect(first(manifest.frames).pivot).toEqual({ x: 0.5, y: 0.875 });
    expect(first(manifest.frames).spriteSourceSize).toEqual({ x: 4, y: 6, width: 8, height: 8 });
  });

  it('refuses to plan an atlas past the size limit, and names the sprite', async () => {
    const input = fixtureInput();
    input.sprites = [
      {
        sprite: sprite({
          id: 's9',
          name: 'wide_banner',
          region: { x: 0, y: 0, width: 4096, height: 1 },
          image: pixels(4096, 1, 'all'),
        }),
        // 4096 px wide at 6x is the top of the shipped export-scale list; 4x
        // already puts one sprite past a whole atlas.
        scale: 4,
      },
    ];

    await expect(buildManifest(input)).rejects.toThrow(AtlasTooLargeError);
    await expect(buildManifest(input)).rejects.toThrow(
      /"wide_banner" is 16384x4 px at this export scale/,
    );
    await expect(buildManifest(input)).rejects.toThrow(/Reduce the export scale/);
  });

  it('is deterministic: the same input twice serialises to identical bytes', async () => {
    const one = serialiseManifest(await buildManifest(fixtureInput()));
    const two = serialiseManifest(await buildManifest(fixtureInput()));
    expect(one).toBe(two);
    expect(one.length).toBeGreaterThan(0);
  });
});

describe('measureTrim and frameGeometry', () => {
  const size = { width: 4, height: 4 };

  it('finds the tight opaque bounds in the sprite grid', () => {
    const measured = measureTrim(pixels(8, 8, { x: 2, y: 3, width: 4, height: 4 }), { width: 8, height: 8 });
    expect(measured).toEqual({ width: 8, height: 8, trim: { x: 2, y: 3, width: 4, height: 4 } });
  });

  it('returns the whole grid when there are no pixels to measure', () => {
    expect(measureTrim(null, { width: 5, height: 6 })).toEqual({
      width: 5,
      height: 6,
      trim: { x: 0, y: 0, width: 5, height: 6 },
    });
  });

  it('returns the whole grid when every pixel is transparent', () => {
    expect(measureTrim(pixels(4, 4, { x: 0, y: 0, width: 0, height: 0 }), size)).toEqual({
      width: 4,
      height: 4,
      trim: { x: 0, y: 0, width: 4, height: 4 },
    });
  });

  it('honours an alpha threshold so anti-aliased fringe does not widen the box', () => {
    const view = pixels(4, 4, { x: 1, y: 1, width: 2, height: 2 });
    view.data[3] = 12; // faint pixel at (0,0)
    expect(measureTrim(view, size, 0).trim).toEqual({ x: 0, y: 0, width: 3, height: 3 });
    expect(measureTrim(view, size, 16).trim).toEqual({ x: 1, y: 1, width: 2, height: 2 });
  });

  it('scales the trim triple into export space', () => {
    const measured = { width: 16, height: 16, trim: { x: 4, y: 2, width: 8, height: 10 } };
    expect(frameGeometry(measured, 0.5)).toEqual({
      sourceSize: { width: 8, height: 8 },
      spriteSourceSize: { x: 2, y: 1, width: 4, height: 5 },
      trimmed: true,
    });
  });

  it('takes sourceSize from the export plan when one is supplied', () => {
    const measured = { width: 10, height: 10, trim: { x: 0, y: 0, width: 10, height: 10 } };
    const geometry = frameGeometry(measured, 1, { width: 10, height: 10 });
    expect(geometry.trimmed).toBe(false);
    expect(geometry.spriteSourceSize).toEqual({ x: 0, y: 0, width: 10, height: 10 });
  });

  it('anchors the pivot at the bottom centre of the content', () => {
    expect(defaultPivot({ width: 8, height: 8, trim: { x: 2, y: 3, width: 4, height: 4 } })).toEqual({
      x: 0.5,
      y: 0.875,
    });
  });
});

describe('packAtlas', () => {
  it('packs tallest-first into power-of-two bounds with a gutter', () => {
    const layout = packAtlas([{ width: 4, height: 4 }, { width: 8, height: 8 }]);
    expect(layout).toEqual({
      width: 8,
      height: 16,
      placements: [
        { x: 0, y: 9, width: 4, height: 4 },
        { x: 0, y: 0, width: 8, height: 8 },
      ],
    });
  });

  it('is deterministic and never overlaps, including for equal boxes', () => {
    const boxes = [
      { width: 12, height: 7 },
      { width: 12, height: 7 },
      { width: 3, height: 20 },
      { width: 9, height: 7 },
      { width: 1, height: 1 },
    ];
    const once = packAtlas(boxes);
    expect(packAtlas(boxes)).toEqual(once);

    for (let a = 0; a < once.placements.length; a++) {
      for (let b = a + 1; b < once.placements.length; b++) {
        const one = once.placements[a]!;
        const two = once.placements[b]!;
        const overlaps =
          one.x < two.x + two.width &&
          two.x < one.x + one.width &&
          one.y < two.y + two.height &&
          two.y < one.y + one.height;
        expect({ a, b, overlaps }).toEqual({ a, b, overlaps: false });
      }
    }
    for (const placement of once.placements) {
      expect(placement.x + placement.width).toBeLessThanOrEqual(once.width);
      expect(placement.y + placement.height).toBeLessThanOrEqual(once.height);
    }
  });

  it('handles the empty and single-sprite cases', () => {
    expect(packAtlas([])).toEqual({ width: 1, height: 1, placements: [] });
    expect(packAtlas([{ width: 32, height: 32 }])).toEqual({
      width: 32,
      height: 32,
      placements: [{ x: 0, y: 0, width: 32, height: 32 }],
    });
  });

  // The cap. Before it, `MAX_ATLAS_SIDE` bounded the candidate WIDTHS only:
  // height was whatever the shelves came to, so a dense sheet at a high export
  // scale planned an atlas past every GPU limit and the exporter went on to
  // allocate a canvas of exactly that size.
  it('fills both axes right up to the limit when the selection just fits', () => {
    const boxes = Array.from({ length: 16 }, () => ({ width: 2048, height: 2048 }));
    const layout = packAtlas(boxes, 0);

    expect({ width: layout.width, height: layout.height }).toEqual({
      width: MAX_ATLAS_SIDE,
      height: MAX_ATLAS_SIDE,
    });
    expect(layout.placements).toHaveLength(16);
    for (const placement of layout.placements) {
      expect(placement.x + placement.width).toBeLessThanOrEqual(MAX_ATLAS_SIDE);
      expect(placement.y + placement.height).toBeLessThanOrEqual(MAX_ATLAS_SIDE);
    }
  });

  it('refuses a selection that cannot fit, naming the atlas it would need', () => {
    const boxes = Array.from({ length: 20 }, () => ({ width: 2048, height: 2048 }));

    expect(() => packAtlas(boxes, 0)).toThrow(AtlasTooLargeError);
    // Says how far past the limit it is, and both ways out — never drops a
    // sprite to make the numbers work.
    expect(() => packAtlas(boxes, 0)).toThrow(
      /These 20 sprites need an atlas of at least 8192x16384 px/,
    );
    expect(() => packAtlas(boxes, 0)).toThrow(
      /Reduce the export scale, or select fewer sprites/,
    );
  });

  it('refuses a single sprite bigger than the whole atlas, and names it', () => {
    const boxes = [
      { width: 64, height: 64 },
      { width: MAX_ATLAS_SIDE + 1, height: 64 },
    ];

    expect(() => packAtlas(boxes, 1, ['coin', 'banner'])).toThrow(AtlasTooLargeError);
    expect(() => packAtlas(boxes, 1, ['coin', 'banner'])).toThrow(
      /"banner" is 8193x64 px at this export scale, larger than the 8192 px atlas limit on its own/,
    );
    // The advice differs from the many-sprites case: deselecting the others
    // would not help.
    expect(() => packAtlas(boxes, 1, ['coin', 'banner'])).toThrow(/or deselect it/);
  });

  it('carries the numbers a caller needs on the error itself', () => {
    try {
      packAtlas([{ width: MAX_ATLAS_SIDE * 2, height: 8 }], 1, ['banner']);
      throw new Error('expected packAtlas to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasTooLargeError);
      expect((error as AtlasTooLargeError).name).toBe('AtlasTooLargeError');
      expect((error as AtlasTooLargeError).limit).toBe(MAX_ATLAS_SIDE);
      expect((error as AtlasTooLargeError).required).toEqual({ width: MAX_ATLAS_SIDE * 2, height: 8 });
    }
  });
});

describe('validateManifest', () => {
  it('rejects a pivot outside 0..1 and says which axis', async () => {
    const manifest = clone(await buildManifest(fixtureInput()));
    first(manifest.frames).pivot.x = 1.5;

    const result = validateManifest(manifest);
    expect(result.valid).toBe(false);
    expect(errorText(result)).toContain('/frames/0/pivot/x');
    expect(errorText(result)).toMatch(/<= 1/);
  });

  it('rejects a missing required field and names it', async () => {
    const manifest = clone(await buildManifest(fixtureInput()));
    delete asMutable(manifest.source)['hash'];

    const result = validateManifest(manifest);
    expect(result.valid).toBe(false);
    expect(errorText(result)).toContain('/source');
    expect(errorText(result)).toContain('missing required property "hash"');
  });

  it('rejects a manifest with no atlas block', async () => {
    const manifest = clone(await buildManifest(fixtureInput()));
    delete asMutable(manifest)['atlas'];
    expect(errorText(validateManifest(manifest))).toContain('missing required property "atlas"');
  });

  it('rejects a frame missing the trim triple', async () => {
    for (const field of ['sourceSize', 'spriteSourceSize', 'trimmed', 'rotated', 'sourceFrame']) {
      const manifest = clone(await buildManifest(fixtureInput()));
      delete asMutable(first(manifest.frames))[field];
      expect(errorText(validateManifest(manifest))).toContain(`missing required property "${field}"`);
    }
  });

  it('rejects an unknown property instead of silently dropping it', async () => {
    const manifest = clone(await buildManifest(fixtureInput()));
    asMutable(first(manifest.frames))['pivotY'] = 0.5;

    const result = validateManifest(manifest);
    expect(result.valid).toBe(false);
    expect(errorText(result)).toContain('unexpected property "pivotY"');
  });

  it('rejects a malformed source hash', async () => {
    const manifest = clone(await buildManifest(fixtureInput()));
    asMutable(manifest.source)['hash'] = 'not-a-sha256';
    expect(errorText(validateManifest(manifest))).toContain('/source/hash');
  });

  it('rejects an archive path that could escape the extraction directory', async () => {
    const manifest = clone(await buildManifest(fixtureInput()));
    first(manifest.frames).file = '../../etc/passwd';
    expect(errorText(validateManifest(manifest))).toContain('/frames/0/file');
  });

  it('rejects a wrong schema discriminator and the superseded version 1', async () => {
    const base: AtlasManifest = clone(await buildManifest(fixtureInput()));

    const wrongSchema = clone(base);
    asMutable(wrongSchema)['schema'] = 'texture-packer/atlas';
    expect(errorText(validateManifest(wrongSchema))).toContain('/schema');

    const oldVersion = clone(base);
    asMutable(oldVersion)['version'] = 1;
    expect(errorText(validateManifest(oldVersion))).toContain('/version');
  });

  it('rejects values that are not manifests at all', () => {
    expect(validateManifest(null).valid).toBe(false);
    expect(validateManifest('sprite-segmenter/manifest').valid).toBe(false);
    expect(validateManifest({}).valid).toBe(false);
    expect(errorText(validateManifest({}))).toContain('missing required property');
  });
});

describe('exportArchive', () => {
  beforeAll(installCanvasShim);

  /** Two sprites the operator named the same, as animation frames usually are. */
  function duplicateNameSprites(): SpriteData[] {
    return [
      canvasSprite('a', 'idle', { x: 0, y: 0, width: 32, height: 32 }, [255, 0, 0]),
      canvasSprite('b', 'idle', { x: 32, y: 0, width: 32, height: 32 }, [0, 0, 255]),
    ];
  }

  async function buildFrom(sprites: SpriteData[]): Promise<AtlasManifest> {
    return buildManifest({ sprites, source: SOURCE, options: DEFAULT_OPTIONS, scale: 1 });
  }

  it('writes an atlas, a manifest and one PNG per sprite', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));

    expect(archiveEntries(zip)).toEqual([
      'atlas.png',
      'manifest.json',
      'sprites/idle.png',
      'sprites/idle_2.png',
    ]);

    const atlas = await entryBytes(zip, 'atlas.png');
    expect(pngSize(atlas)).toEqual({ width: manifest.atlas.width, height: manifest.atlas.height });

    // Each sprite's pixels really are at its declared atlas rectangle.
    for (const frame of manifest.frames) {
      const expected = frame.name === 'idle' ? [255, 0, 0, 255] : [0, 0, 255, 255];
      expect(pngPixel(atlas, frame.frame.x, frame.frame.y)).toEqual(expected);
    }
    // …and the gutter between them is untouched.
    const gap = first(manifest.frames);
    expect(pngPixel(atlas, gap.frame.x, gap.frame.y + gap.frame.height)).toEqual([0, 0, 0, 0]);
  });

  it('writes one distinct PNG per sprite when two sprites share a name', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    expect(manifest.frames.map((frame) => frame.file)).toEqual([
      'sprites/idle.png',
      'sprites/idle_2.png',
    ]);

    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));
    const one = await entryBytes(zip, 'sprites/idle.png');
    const two = await entryBytes(zip, 'sprites/idle_2.png');
    expect(pngSize(one)).toEqual({ width: 32, height: 32 });
    expect(pngSize(two)).toEqual({ width: 32, height: 32 });

    // The regression this guards: pairing by name handed both frames the first
    // sprite, so idle.png was written twice and idle_2.png never at all. Equal
    // sizes hid it; the pixels do not.
    expect(pngPixel(one, 4, 4)).toEqual([255, 0, 0, 255]);
    expect(pngPixel(two, 4, 4)).toEqual([0, 0, 255, 255]);
    expect(Buffer.compare(one, two)).not.toBe(0);
  });

  it('applies the trim: margins are cut from the pixels and restored by the triple', async () => {
    const sprites = [
      canvasSprite('a', 'gem', { x: 0, y: 0, width: 16, height: 16 }, [20, 200, 60], {
        x: 3,
        y: 4,
        width: 6,
        height: 5,
      }),
    ];
    const manifest = await buildFrom(sprites);
    const frame = first(manifest.frames);

    expect(frame.trimmed).toBe(true);
    expect(frame.sourceSize).toEqual({ width: 16, height: 16 });
    expect(frame.spriteSourceSize).toEqual({ x: 3, y: 4, width: 6, height: 5 });

    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));
    const png = await entryBytes(zip, frame.file);

    // Written CROPPED — 6x5, not the 16x16 padded region version 1 shipped.
    expect(pngSize(png)).toEqual({ width: 6, height: 5 });
    // Its top-left is the content's top-left, and the triple says where that was.
    expect(pngPixel(png, 0, 0)).toEqual([20, 200, 60, 255]);
    expect(pngPixel(png, 5, 4)).toEqual([20, 200, 60, 255]);
    expect({
      x: frame.spriteSourceSize.x,
      y: frame.spriteSourceSize.y,
      width: frame.sourceSize.width,
      height: frame.sourceSize.height,
    }).toEqual({ x: 3, y: 4, width: 16, height: 16 });
  });

  it('produces a byte-identical atlas and manifest on every run', async () => {
    const runOne = await readArchive(await exportArchive({ sprites: duplicateNameSprites(), manifest: await buildFrom(duplicateNameSprites()), scale: 1 }));
    const runTwo = await readArchive(await exportArchive({ sprites: duplicateNameSprites(), manifest: await buildFrom(duplicateNameSprites()), scale: 1 }));

    expect(Buffer.compare(await entryBytes(runOne, 'atlas.png'), await entryBytes(runTwo, 'atlas.png'))).toBe(0);
    expect(await entryBytes(runOne, 'manifest.json')).toEqual(await entryBytes(runTwo, 'manifest.json'));
  });

  it('refuses to emit an archive when the manifest is invalid', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    first(manifest.frames).pivot.y = 1.5;

    await expect(exportArchive({ sprites, manifest, scale: 1 })).rejects.toThrow(/pivot\/y/);
  });

  it('refuses to write when the manifest geometry does not match the pixels', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    first(manifest.frames).spriteSourceSize = { x: 4, y: 4, width: 32, height: 32 };

    await expect(exportArchive({ sprites, manifest, scale: 1 })).rejects.toThrow(/trims to/);
  });

  it('refuses to write when sprites and frames are out of step', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);

    await expect(exportArchive({ sprites: [first(sprites)], manifest, scale: 1 })).rejects.toThrow(
      /describes 2 frame\(s\) but 1 sprite\(s\)/,
    );

    const renamed = [...sprites];
    renamed[1] = canvasSprite('c', 'walk', { x: 32, y: 0, width: 32, height: 32 }, [0, 255, 0]);
    await expect(exportArchive({ sprites: renamed, manifest, scale: 1 })).rejects.toThrow(
      /pairs sprites and frames by position/,
    );
  });

  it('refuses to export under a scale policy the manifest was not planned for', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    await expect(exportArchive({ sprites, manifest, scale: 2 })).rejects.toThrow(/planned at scale 1/);
  });

  it('reports one progress unit per sprite, then ramps through compression to the total', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    const ticks: Array<[number, number]> = [];

    await exportArchive({
      sprites,
      manifest,
      scale: 1,
      onProgress: (done, total) => ticks.push([done, total]),
    });

    const total = sprites.length + 1;
    expect(ticks.every(([, t]) => t === total)).toBe(true);
    // The first n ticks are the sprite loop, one per sprite, in order. (Later
    // ticks cannot be told apart by value alone: compression opens at 0%, which
    // lands on the same `done` as the final sprite.)
    expect(ticks.slice(0, sprites.length).map(([done]) => done)).toEqual([1, 2]);
    // Never goes backwards, never overshoots, and lands exactly on the total.
    for (let i = 1; i < ticks.length; i++) {
      expect(ticks[i]![0]).toBeGreaterThanOrEqual(ticks[i - 1]![0]);
      expect(ticks[i]![0]).toBeLessThanOrEqual(total);
    }
    expect(ticks.at(-1)).toEqual([total, total]);
    // Compression reported too, not just the sprite loop.
    expect(ticks.length).toBeGreaterThan(sprites.length + 1);
  });

  it('hands the event loop a turn between sprites so the tab keeps breathing', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);

    // A macrotask queued before the export can only run if the loop yields.
    let timerRan = false;
    setTimeout(() => {
      timerRan = true;
    }, 0);

    const seen: boolean[] = [];
    await exportArchive({
      sprites,
      manifest,
      scale: 1,
      sliceMs: 0,
      onProgress: () => {
        // The first n ticks are the sprite loop.
        if (seen.length < sprites.length) seen.push(timerRan);
      },
    });

    expect(seen).toHaveLength(sprites.length);
    expect(seen.at(-1)).toBe(true);
  });

  it('stops on a cancel and produces nothing', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);

    const signal = { cancelled: true };
    await expect(exportArchive({ sprites, manifest, scale: 1, signal })).rejects.toSatisfy(isCancelled);
  });

  it('stops mid-loop when the signal flips, without writing the rest', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);

    const signal = { cancelled: false };
    const ticks: number[] = [];
    const promise = exportArchive({
      sprites,
      manifest,
      scale: 1,
      signal,
      sliceMs: 0,
      onProgress: (done) => {
        ticks.push(done);
        // Cancel the moment the first sprite is on disk.
        signal.cancelled = true;
      },
    });

    await expect(promise).rejects.toSatisfy(isCancelled);
    // It stopped at the check before sprite two rather than finishing the loop.
    expect(ticks).toEqual([1]);
  });

  it('stamps every entry with the fixed archive date and no directory records', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));

    const entries = Object.values(zip.files);
    expect(entries).toHaveLength(4);
    // A directory record would carry `new Date()` and break byte-reproducibility
    // for two exports more than one DOS tick apart.
    expect(entries.filter((entry) => entry.dir)).toEqual([]);
    expect(new Set(entries.map((entry) => entry.date.getTime())).size).toBe(1);
    expect(first(entries).date.getFullYear()).toBeLessThan(2000);
  });

  it('passes the reference adapter — the real export, not a hand-built fixture', async () => {
    const sprites = [
      canvasSprite('a', 'idle', { x: 0, y: 0, width: 32, height: 32 }, [255, 0, 0]),
      canvasSprite('b', 'gem', { x: 40, y: 0, width: 16, height: 16 }, [20, 200, 60], {
        x: 3,
        y: 4,
        width: 6,
        height: 5,
      }),
    ];
    const manifest = await buildFrom(sprites);
    const blob = await exportArchive({ sprites, manifest, scale: 1 });

    const result = runAdapter(Buffer.from(await blob.arrayBuffer()));
    expect(result.output).toContain('RESULT: PASS');
    // The pass has to be a pass of the check that matters: the adapter says how
    // many frames it compared against the atlas, and it must be all of them.
    expect(result.output).toContain('2 of 2 frame(s) compared against atlas.png pixel for pixel');
    expect(result.output).not.toContain('not compared');
    expect(result.code).toBe(0);
  });

  it('fails the reference adapter when the atlas holds the wrong sprite in the right rectangle', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));

    const [one, two] = manifest.frames;
    if (!one || !two) throw new Error('expected two frames');

    // Nothing in the manifest changes and neither standalone PNG moves: the
    // rectangles are the right size, in the right place, and hold each other's
    // pixels. Every check this adapter had before this one still passes.
    const bytes = await tamperAtlas(zip, (atlas) => {
      const red = readBlock(atlas, one.frame);
      const blue = readBlock(atlas, two.frame);
      writeBlock(atlas, one.frame, blue);
      writeBlock(atlas, two.frame, red);
    });

    const result = runAdapter(bytes);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`frames[0] "${one.name}"`);
    expect(result.output).toContain(`atlas pixels do not match "${one.file}"`);
    // Both colours are named, so a reader can see which sprite landed where:
    // blue is in the atlas where red belongs.
    expect(result.output).toContain('atlas has rgba(0,0,255,255)');
    expect(result.output).toContain(`"${one.file}" has rgba(255,0,0,255)`);
    expect(result.output).toContain('1024 of 1024 px differ');
  });

  it('fails the reference adapter when one frame is blitted a pixel off', async () => {
    const sprites = [canvasSprite('a', 'idle', { x: 0, y: 0, width: 32, height: 32 }, [255, 0, 0])];
    const manifest = await buildFrom(sprites);
    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));
    const frame = first(manifest.frames);

    // The sprite shifted one column right inside its own rectangle: the rect is
    // right, the blit offset is not. The sprite is one flat colour, so only the
    // column that fell off the edge gives it away — which is exactly how an
    // off-by-one reaches an engine unnoticed.
    const bytes = await tamperAtlas(zip, (atlas) => {
      const block = readBlock(atlas, frame.frame);
      const shifted = new Uint8ClampedArray(block.length);
      for (let y = 0; y < frame.frame.height; y++) {
        for (let x = 1; x < frame.frame.width; x++) {
          const from = (y * frame.frame.width + x - 1) * 4;
          shifted.set(block.subarray(from, from + 4), (y * frame.frame.width + x) * 4);
        }
      }
      writeBlock(atlas, frame.frame, shifted);
    });

    const result = runAdapter(bytes);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`atlas pixels do not match "${frame.file}"`);
    expect(result.output).toContain('which is (0,0) in the frame');
    expect(result.output).toContain('atlas has rgba(0,0,0,0)');
    expect(result.output).toContain(`"${frame.file}" has rgba(255,0,0,255)`);
    expect(result.output).toContain('32 of 1024 px differ');
  });

  it('refuses to allocate an atlas canvas past the size limit', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    // A manifest this module did not plan — hand-edited, or from another tool.
    // `createCanvas` would ask for width x height x 4 bytes without blinking.
    manifest.atlas = { ...manifest.atlas, height: MAX_ATLAS_SIDE * 4 };

    await expect(exportArchive({ sprites, manifest, scale: 1 })).rejects.toThrow(AtlasTooLargeError);
    await expect(exportArchive({ sprites, manifest, scale: 1 })).rejects.toThrow(
      /past the 8192x8192 px limit\. Reduce the export scale, or select fewer sprites/,
    );
  });

  it('fails the reference adapter when two atlas rectangles are made to overlap', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));

    const tampered = clone(manifest);
    const [one, two] = tampered.frames;
    if (!one || !two) throw new Error('expected two frames');
    two.frame = { ...two.frame, x: one.frame.x, y: one.frame.y };
    zip.file('manifest.json', serialiseManifest(tampered));

    const result = runAdapter(await zip.generateAsync({ type: 'nodebuffer' }));
    expect(result.output).toContain('overlaps');
    expect(result.code).toBe(1);
  });

  it('fails the reference adapter when the atlas size is misdeclared', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildFrom(sprites);
    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));

    const tampered = clone(manifest);
    tampered.atlas = { ...tampered.atlas, width: tampered.atlas.width * 2 };
    zip.file('manifest.json', serialiseManifest(tampered));

    const result = runAdapter(await zip.generateAsync({ type: 'nodebuffer' }));
    expect(result.output).toContain('manifest says the atlas is');
    expect(result.code).toBe(1);
  });
});
