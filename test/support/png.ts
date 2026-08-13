/**
 * A PNG codec for the corpus tests.
 *
 * Node has no `createImageBitmap` and no canvas, so the eleven fixture sheets in
 * `test/fixtures/` cannot be decoded by anything the app ships. This is the
 * inverse of the encoder in `tools/make-fixtures.mjs`: enough of the format to
 * read what that tool writes (8-bit, non-interlaced, RGB or RGBA) and to write
 * what the export shim needs.
 *
 * All five row filters are implemented rather than assuming filter 0. The
 * corpus generator only emits `None` today, but a decoder that silently
 * mis-reads a re-encoded fixture would turn a detection regression into a
 * "detection changed" mystery.
 */
import { deflateSync, inflateSync } from 'node:zlib';
import type { PixelBuffer } from '../../src/core/imageOps';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) {
    c = (CRC_TABLE[(c ^ (bytes[index] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** RGBA PNG bytes for a pixel buffer. Used by the export canvas shim. */
export function encodePng(width: number, height: number, rgba: Uint8ClampedArray): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from(SIGNATURE),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Decode an 8-bit, non-interlaced RGB/RGBA PNG into the pipeline's buffer type. */
export function decodePng(bytes: Buffer): PixelBuffer {
  for (let index = 0; index < SIGNATURE.length; index++) {
    if (bytes[index] !== SIGNATURE[index]) throw new Error('not a PNG: bad signature');
  }

  let width = 0;
  let height = 0;
  let channels = 0;
  const parts: Buffer[] = [];
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      const colourType = data[9];
      const interlace = data[12];
      if (depth !== 8) throw new Error(`unsupported PNG bit depth ${String(depth)} (need 8)`);
      if (interlace !== 0) throw new Error('interlaced PNGs are not supported');
      if (colourType === 6) channels = 4;
      else if (colourType === 2) channels = 3;
      else throw new Error(`unsupported PNG colour type ${String(colourType)} (need 2 or 6)`);
    } else if (type === 'IDAT') {
      parts.push(data);
    } else if (type === 'IEND') {
      break;
    }

    offset += length + 12;
  }

  if (width === 0 || height === 0 || channels === 0) throw new Error('PNG has no usable IHDR');

  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const out = new Uint8ClampedArray(width * height * 4);
  const line = new Uint8Array(stride);
  const previous = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart] ?? 0;
    for (let index = 0; index < stride; index++) {
      const value = raw[rowStart + 1 + index] ?? 0;
      const left = index >= channels ? (line[index - channels] ?? 0) : 0;
      const up = previous[index] ?? 0;
      const upLeft = index >= channels ? (previous[index - channels] ?? 0) : 0;
      line[index] = unfilter(filter, value, left, up, upLeft);
    }

    for (let x = 0; x < width; x++) {
      const from = x * channels;
      const to = (y * width + x) * 4;
      out[to] = line[from] ?? 0;
      out[to + 1] = line[from + 1] ?? 0;
      out[to + 2] = line[from + 2] ?? 0;
      out[to + 3] = channels === 4 ? (line[from + 3] ?? 0) : 255;
    }

    previous.set(line);
  }

  return { data: out, width, height };
}

function unfilter(filter: number, value: number, left: number, up: number, upLeft: number): number {
  switch (filter) {
    case 0:
      return value;
    case 1:
      return (value + left) & 0xff;
    case 2:
      return (value + up) & 0xff;
    case 3:
      return (value + ((left + up) >> 1)) & 0xff;
    case 4:
      return (value + paeth(left, up, upLeft)) & 0xff;
    default:
      throw new Error(`unknown PNG row filter ${filter}`);
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
