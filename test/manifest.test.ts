/**
 * Manifest build + schema tests (TARGET.md outcome 1).
 *
 * Runs under `vitest --environment node`: no DOM, so sprite pixels are supplied
 * as `ImageData`-shaped literals, which is exactly the path a Web Worker takes.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildManifest,
  computeTrim,
  serialiseManifest,
  type BuildManifestInput,
  type ManifestSpriteInput,
} from '../src/core/manifest/build';
import { validateManifest } from '../src/core/manifest/schema';
import { exportArchive } from '../src/core/export/zip';
import {
  DEFAULT_OPTIONS,
  type SpriteAlternative,
  type SpriteData,
  type SpriteManifest,
} from '../src/core/contracts';

// ── Fixtures ──────────────────────────────────────────────────────────────

const SOURCE_HASH = 'a'.repeat(64);
const SEED_HASH = 'b'.repeat(64);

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

  return {
    sprites: entries,
    source: { name: 'sheet.png', width: 128, height: 64, hash: SOURCE_HASH },
    options: DEFAULT_OPTIONS,
  };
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
    // Copy through Uint8Array: node's Buffer is typed over ArrayBufferLike,
    // which does not satisfy BlobPart once node types are in scope.
    callback(new Blob([new Uint8Array(encodePng(this.width, this.height, this.pixels))], { type }));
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

/** A canvas filled with one colour, standing in for a sprite's pixels. */
function shimCanvas(width: number, height: number, colour: [number, number, number]): ShimCanvas {
  const canvas = new ShimCanvas();
  canvas.width = width;
  canvas.height = height;
  const pixels = canvas.pixels;
  for (let i = 0; i < width * height; i++) {
    pixels[i * 4] = colour[0];
    pixels[i * 4 + 1] = colour[1];
    pixels[i * 4 + 2] = colour[2];
    pixels[i * 4 + 3] = 255;
  }
  return canvas;
}

function canvasSprite(
  id: string,
  name: string,
  region: { x: number; y: number; width: number; height: number },
  colour: [number, number, number],
): SpriteData {
  const canvas = shimCanvas(region.width, region.height, colour);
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
  });

  it('fills the frame from the region and the archive path from the name', async () => {
    const manifest = await buildManifest(fixtureInput());
    const frame = first(manifest.frames);

    expect(manifest.schema).toBe('sprite-segmenter/manifest');
    expect(manifest.version).toBe(1);
    expect(frame.name).toBe('hero_idle');
    expect(frame.file).toBe('sprites/hero_idle.png');
    expect(frame.frame).toEqual({ x: 10, y: 20, width: 8, height: 8 });
    expect(frame.sourceHash).toBe(SOURCE_HASH);
    expect(frame.origin).toBe('detected');
    expect(frame.size).toEqual({ width: 8, height: 8 });
  });

  it('trims to the opaque content and pivots at its bottom centre', async () => {
    const manifest = await buildManifest(fixtureInput());
    const frame = first(manifest.frames);

    // Opaque block is x 2..5, y 3..6 of an 8x8 crop at (10,20).
    expect(frame.trimmed).toEqual({ x: 12, y: 23, width: 4, height: 4 });
    // Bottom centre of the trim box, normalised in frame space:
    // x = (12 + 4/2 - 10) / 8, y = (23 + 4 - 20) / 8.
    expect(frame.pivot).toEqual({ x: 0.5, y: 0.875 });
  });

  it('falls back to the full frame when nothing is transparent', async () => {
    const manifest = await buildManifest(fixtureInput());
    const frame = manifest.frames[1];
    expect(frame).toBeDefined();
    expect(frame?.trimmed).toEqual(frame?.frame);
    expect(frame?.pivot).toEqual({ x: 0.5, y: 1 });
  });

  it('records the export scale and the scaled pixel size', async () => {
    const manifest = await buildManifest(fixtureInput());
    const frame = manifest.frames[1];
    expect(frame?.scale).toBe(0.5);
    expect(frame?.size).toEqual({ width: 8, height: 8 });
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
    const clash = sprite({
      id: 's3',
      name: 'hero idle',
      region: { x: 60, y: 0, width: 8, height: 8 },
      image: pixels(8, 8, 'all'),
    });
    const clashAgain = sprite({
      id: 's4',
      name: 'hero/idle',
      region: { x: 70, y: 0, width: 8, height: 8 },
      image: pixels(8, 8, 'all'),
    });
    input.sprites = [...input.sprites, { sprite: clash }, { sprite: clashAgain }];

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
    // 8x8 and 16x16 crops at 2x.
    expect(manifest.frames.map((frame) => frame.size)).toEqual([
      { width: 16, height: 16 },
      { width: 32, height: 32 },
    ]);
    // Trim and pivot are frame-space, so scaling does not move them.
    expect(first(manifest.frames).pivot).toEqual({ x: 0.5, y: 0.875 });
  });

  it('is deterministic: the same input twice serialises to identical bytes', async () => {
    const one = serialiseManifest(await buildManifest(fixtureInput()));
    const two = serialiseManifest(await buildManifest(fixtureInput()));
    expect(one).toBe(two);
    expect(one.length).toBeGreaterThan(0);
  });
});

describe('computeTrim', () => {
  it('maps bounds back into frame space when the alternative has a different resolution', () => {
    // A 16x16 alternative standing in for an 8x8 frame: every measurement halves.
    const frame = { x: 100, y: 200, width: 8, height: 8 };
    const trimmed = computeTrim(frame, pixels(16, 16, { x: 4, y: 0, width: 8, height: 6 }));
    expect(trimmed).toEqual({ x: 102, y: 200, width: 4, height: 3 });
  });

  it('returns the whole frame when there are no pixels to measure', () => {
    const frame = { x: 1, y: 2, width: 5, height: 6 };
    expect(computeTrim(frame, null)).toEqual(frame);
  });

  it('returns the whole frame when every pixel is transparent', () => {
    const frame = { x: 1, y: 2, width: 4, height: 4 };
    expect(computeTrim(frame, pixels(4, 4, { x: 0, y: 0, width: 0, height: 0 }))).toEqual(frame);
  });

  it('honours an alpha threshold so anti-aliased fringe does not widen the box', () => {
    const view = pixels(4, 4, { x: 1, y: 1, width: 2, height: 2 });
    view.data[3] = 12; // faint pixel at (0,0)
    const frame = { x: 0, y: 0, width: 4, height: 4 };
    expect(computeTrim(frame, view, 0)).toEqual({ x: 0, y: 0, width: 3, height: 3 });
    expect(computeTrim(frame, view, 16)).toEqual({ x: 1, y: 1, width: 2, height: 2 });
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

    const result = validateManifest(manifest);
    expect(result.valid).toBe(false);
    expect(errorText(result)).toContain('/source/hash');
  });

  it('rejects an archive path that could escape the extraction directory', async () => {
    const manifest = clone(await buildManifest(fixtureInput()));
    first(manifest.frames).file = '../../etc/passwd';

    const result = validateManifest(manifest);
    expect(result.valid).toBe(false);
    expect(errorText(result)).toContain('/frames/0/file');
  });

  it('rejects a wrong schema discriminator and a future version', async () => {
    const base: SpriteManifest = clone(await buildManifest(fixtureInput()));

    const wrongSchema = clone(base);
    asMutable(wrongSchema)['schema'] = 'texture-packer/atlas';
    expect(errorText(validateManifest(wrongSchema))).toContain('/schema');

    const futureVersion = clone(base);
    asMutable(futureVersion)['version'] = 2;
    expect(errorText(validateManifest(futureVersion))).toContain('/version');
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

  const source = { name: 'sheet.png', width: 128, height: 128, hash: SOURCE_HASH };

  /** Two sprites the operator named the same, as animation frames usually are. */
  function duplicateNameSprites(): SpriteData[] {
    return [
      canvasSprite('a', 'idle', { x: 0, y: 0, width: 32, height: 32 }, [255, 0, 0]),
      canvasSprite('b', 'idle', { x: 32, y: 0, width: 32, height: 32 }, [0, 0, 255]),
    ];
  }

  it('writes one distinct PNG per sprite when two sprites share a name', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildManifest({ sprites, source, options: DEFAULT_OPTIONS, scale: 1 });
    expect(manifest.frames.map((frame) => frame.file)).toEqual([
      'sprites/idle.png',
      'sprites/idle_2.png',
    ]);

    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));
    expect(archiveEntries(zip)).toEqual(['manifest.json', 'sprites/idle.png', 'sprites/idle_2.png']);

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

  it('writes every frame file and nothing else, including a scaled frame', async () => {
    const sprites = [
      canvasSprite('a', 'hero', { x: 0, y: 0, width: 32, height: 32 }, [10, 200, 90]),
      canvasSprite('b', 'coin', { x: 40, y: 0, width: 16, height: 16 }, [200, 180, 20]),
      canvasSprite('c', 'hero', { x: 0, y: 40, width: 8, height: 8 }, [90, 10, 200]),
    ];
    const manifest = await buildManifest({
      sprites: [{ sprite: sprites[0]! }, { sprite: sprites[1]!, scale: 0.5 }, { sprite: sprites[2]! }],
      source,
      options: DEFAULT_OPTIONS,
    });

    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 'auto' }));
    const expected = [...manifest.frames.map((frame) => frame.file), 'manifest.json'].sort();
    expect(archiveEntries(zip)).toEqual(expected);

    for (const frame of manifest.frames) {
      const bytes = await entryBytes(zip, frame.file);
      expect({ file: frame.file, ...pngSize(bytes) }).toEqual({ file: frame.file, ...frame.size });
    }
    // The 16x16 crop exported at 0.5 really is halved on disk.
    expect(pngSize(await entryBytes(zip, 'sprites/coin.png'))).toEqual({ width: 8, height: 8 });

    const shipped: unknown = JSON.parse(await (zip.file('manifest.json')?.async('string') ?? Promise.resolve('')));
    expect(validateManifest(shipped).valid).toBe(true);
    expect(serialiseManifest(manifest)).toBe(await zip.file('manifest.json')?.async('string'));
  });

  it('refuses to emit an archive when the manifest is invalid', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildManifest({ sprites, source, options: DEFAULT_OPTIONS, scale: 1 });
    first(manifest.frames).pivot.y = 1.5;

    await expect(exportArchive({ sprites, manifest, scale: 1 })).rejects.toThrow(/pivot\/y/);
  });

  it('refuses to write when sprites and frames are out of step', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildManifest({ sprites, source, options: DEFAULT_OPTIONS, scale: 1 });

    await expect(exportArchive({ sprites: [sprites[0]!], manifest, scale: 1 })).rejects.toThrow(
      /describes 2 frame\(s\) but 1 sprite\(s\)/,
    );

    const renamed = [...sprites];
    renamed[1] = canvasSprite('c', 'walk', { x: 32, y: 0, width: 32, height: 32 }, [0, 255, 0]);
    await expect(exportArchive({ sprites: renamed, manifest, scale: 1 })).rejects.toThrow(
      /pairs sprites and frames by position/,
    );
  });

  it('passes the reference adapter — the real export, not a hand-built fixture', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildManifest({ sprites, source, options: DEFAULT_OPTIONS, scale: 1 });
    const blob = await exportArchive({ sprites, manifest, scale: 1 });

    const result = runAdapter(Buffer.from(await blob.arrayBuffer()));
    expect(result.output).toContain('RESULT: PASS');
    expect(result.code).toBe(0);
  });

  it('fails the reference adapter once the archive is tampered with', async () => {
    const sprites = duplicateNameSprites();
    const manifest = await buildManifest({ sprites, source, options: DEFAULT_OPTIONS, scale: 1 });
    const zip = await readArchive(await exportArchive({ sprites, manifest, scale: 1 }));

    const tampered = clone(manifest);
    first(tampered.frames).size = { width: 64, height: 64 };
    zip.file('manifest.json', serialiseManifest(tampered));

    const result = runAdapter(await zip.generateAsync({ type: 'nodebuffer' }));
    expect(result.output).toContain('size mismatch');
    expect(result.code).toBe(1);
  });
});
