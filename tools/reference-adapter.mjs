#!/usr/bin/env node
/**
 * Reference adapter for Sprite Intelligent Segmenter export archives.
 *
 *   node tools/reference-adapter.mjs <archive.zip>
 *
 * This is the "adapter-loaded" half of TARGET.md outcome 1: it plays the part
 * of a downstream tools pipeline that has only the archive and the published
 * schema, and it fails the way a real importer would fail — loudly, with the
 * frame name and the two numbers that disagree.
 *
 * What it checks, in order:
 *   1. the archive opens and contains `manifest.json`;
 *   2. `manifest.json` is JSON and validates against
 *      `schema/sprite-manifest.schema.json` (draft 2020-12);
 *   3. the atlas PNG exists, decodes, and its real pixel size matches `atlas`;
 *   4. for every frame: `frame` lies inside the atlas, the standalone PNG at
 *      `frames[].file` exists and matches `frame`'s dimensions, THE ATLAS
 *      SUB-RECTANGLE AT `frame` HOLDS THAT PNG'S PIXELS, `spriteSourceSize`
 *      lies inside `sourceSize`, `frame`'s dimensions agree with
 *      `spriteSourceSize` (swapped when `rotated`), `trimmed` agrees with the
 *      offsets, and `pivot` is within 0..1;
 *   5. no two frames overlap in the atlas;
 *   6. names and files are unique, and nothing in the archive is orphaned.
 *
 * WHY THE PIXEL COMPARISON IS THE POINT. An engine loads `atlas.png` and draws
 * each sprite from `frames[].frame`; the standalone PNGs are a convenience it
 * never opens. Checking the standalone PNG's IHDR against the frame rectangle —
 * all this did before — proves only that two numbers agree. A packer that
 * blitted the wrong sprite into the right rectangle, or wrote the atlas one
 * pixel off, passed that check and rendered garbage in-engine. So the atlas is
 * decoded and every frame's rectangle is compared against its PNG pixel for
 * pixel, and a disagreement is reported with the coordinate and both colours.
 *
 * Deliberately standalone: it reads the schema from disk, decodes PNGs with its
 * own decoder and re-implements the error formatting rather than importing the
 * app's TypeScript, so it keeps working as an acceptance check even if the app
 * does not build.
 *
 * Exit codes: 0 all checks passed, 1 the archive failed a check, 2 the archive
 * could not be read at all.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
import { inflateSync } from 'node:zlib';
import process from 'node:process';
import JSZip from 'jszip';
import Ajv2020 from 'ajv/dist/2020.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolvePath(HERE, '..', 'schema', 'sprite-manifest.schema.json');
const MANIFEST_ENTRY = 'manifest.json';
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const EXIT_OK = 0;
const EXIT_INVALID = 1;
const EXIT_UNREADABLE = 2;

async function main() {
  const archivePath = process.argv[2];
  if (!archivePath || archivePath === '--help' || archivePath === '-h') {
    process.stdout.write(
      'Usage: node tools/reference-adapter.mjs <archive.zip>\n\n' +
        'Validates a Sprite Segmenter export archive against the published manifest\n' +
        'schema and checks every frame against the PNG it points at.\n',
    );
    process.exit(archivePath ? EXIT_OK : EXIT_UNREADABLE);
  }

  const absolute = resolvePath(process.cwd(), archivePath);
  const report = new Report(absolute);

  let bytes;
  try {
    bytes = readFileSync(absolute);
  } catch (error) {
    report.fatal(`cannot read ${absolute}: ${error instanceof Error ? error.message : String(error)}`);
    return report.finish();
  }

  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error) {
    report.fatal(`not a readable ZIP archive: ${error instanceof Error ? error.message : String(error)}`);
    return report.finish();
  }

  const entries = Object.keys(zip.files)
    .filter((name) => !zip.files[name].dir)
    .sort();
  report.step('archive readable', `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`);

  const manifestEntry = zip.file(MANIFEST_ENTRY);
  if (!manifestEntry) {
    report.step('manifest.json present', null, `archive has no ${MANIFEST_ENTRY} at its root`);
    report.listEntries(entries);
    return report.finish();
  }
  report.step('manifest.json present', 'found');

  let manifest;
  try {
    manifest = JSON.parse(await manifestEntry.async('string'));
  } catch (error) {
    report.step('manifest.json parses', null, `not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return report.finish();
  }
  report.step('manifest.json parses', 'ok');

  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
  const validate = ajv.compile(schema);

  if (!validate(manifest)) {
    const problems = (validate.errors ?? []).map(describeError);
    report.step('schema validation', null, ...problems);
    report.note(`schema: ${schema.$id}`);
    return report.finish();
  }
  report.step(
    'schema validation',
    `${manifest.schema} v${manifest.version}, ${manifest.frames.length} frame(s)`,
  );
  report.note(`generator: ${manifest.generator.name} ${manifest.generator.version}`);
  report.note(`source:    ${manifest.source.name} ${manifest.source.width}x${manifest.source.height}`);
  report.note(`atlas:     ${manifest.atlas.file} ${manifest.atlas.width}x${manifest.atlas.height}`);
  report.note(`schema:    ${schema.$id}`);

  const atlas = await checkAtlas(zip, manifest, report);
  await checkFrames(zip, manifest, report, atlas);
  checkOverlaps(manifest, report);
  checkArchiveHygiene(entries, manifest, report);

  return report.finish();
}

/**
 * The atlas is the whole point of the archive: it must exist, decode, and be
 * the size claimed. Returns the decoded image so every frame can be compared
 * against it, or `null` when there is nothing to compare against.
 */
async function checkAtlas(zip, manifest, report) {
  const entry = zip.file(manifest.atlas.file);
  if (!entry) {
    report.step('atlas present', null, `"${manifest.atlas.file}" is not in the archive`);
    return null;
  }

  const png = await entry.async('nodebuffer');
  let image;
  try {
    image = decodePng(png);
  } catch (error) {
    report.step(
      'atlas present',
      null,
      `"${manifest.atlas.file}" could not be decoded (${png.length} bytes): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }

  if (image.width !== manifest.atlas.width || image.height !== manifest.atlas.height) {
    report.step(
      'atlas present',
      null,
      `manifest says the atlas is ${manifest.atlas.width}x${manifest.atlas.height}, ` +
        `"${manifest.atlas.file}" is ${image.width}x${image.height}`,
    );
    return null;
  }
  report.step('atlas present', `${image.width}x${image.height}, ${(png.length / 1024).toFixed(1)} KiB`);
  return image;
}

async function checkFrames(zip, manifest, report, atlas) {
  report.section(`frames (${manifest.frames.length})`);

  let comparedFrames = 0;
  let comparedPixels = 0;
  let uncompared = 0;

  for (let index = 0; index < manifest.frames.length; index++) {
    const frame = manifest.frames[index];
    const label = `frames[${index}] "${frame.name}"`;
    const problems = [];

    const entry = zip.file(frame.file);
    let sprite = null;
    if (!entry) {
      problems.push(`file "${frame.file}" is not in the archive`);
    } else {
      const png = await entry.async('nodebuffer');
      try {
        sprite = decodePng(png);
      } catch (error) {
        problems.push(
          `file "${frame.file}" could not be decoded (${png.length} bytes): ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (sprite && (sprite.width !== frame.frame.width || sprite.height !== frame.frame.height)) {
        problems.push(
          `size mismatch: the atlas rectangle is ${frame.frame.width}x${frame.frame.height}, ` +
            `"${frame.file}" is ${sprite.width}x${sprite.height}`,
        );
        sprite = null;
      }
    }

    const inAtlas = atlasProblems(frame, manifest.atlas);
    for (const problem of inAtlas) problems.push(problem);
    for (const problem of trimProblems(frame)) problems.push(problem);
    for (const problem of pivotProblems(frame)) problems.push(problem);

    // The check an engine would notice: the pixels it will actually draw.
    // Skipped only when there is nothing coherent to compare — no atlas, no
    // readable PNG, a rectangle that already fell outside the atlas, or a
    // rotation this adapter does not reorient. Every one of those is reported
    // in its own right, so no frame goes unverified in silence.
    const comparable = Boolean(atlas) && Boolean(sprite) && inAtlas.length === 0;
    if (comparable && !frame.rotated) {
      const difference = comparePixels(atlas, sprite, frame.frame);
      comparedFrames++;
      comparedPixels += frame.frame.width * frame.frame.height;
      if (difference) problems.push(differenceText(frame, manifest.atlas.file, difference));
    } else if (atlas) {
      uncompared++;
    }

    const shown = sprite ? `${sprite.width}x${sprite.height}` : '-';
    report.frame(label, rectText(frame.frame), shown, problems);
    if (comparable && frame.rotated) {
      report.warn(
        `"${frame.name}" is marked rotated; this adapter compares unrotated frames only, ` +
          'so its atlas pixels were NOT verified',
      );
    }
  }

  if (!atlas) {
    report.note(`atlas pixels NOT compared — ${manifest.atlas.file} could not be read`);
    return;
  }
  report.note(
    `${comparedFrames} of ${manifest.frames.length} frame(s) compared against ${manifest.atlas.file} ` +
      `pixel for pixel (${comparedPixels} px)` +
      (uncompared > 0 ? `; ${uncompared} not compared, see above` : ''),
  );
}

/**
 * Compare a frame's atlas rectangle against its standalone PNG.
 *
 * Returns `null` when they agree, otherwise the first disagreeing coordinate,
 * both colours, and how many pixels differ in total — the first coordinate says
 * *where* the packer went wrong (a corner means a wrong sprite, an edge column
 * means an off-by-one blit) and the count says how badly.
 */
function comparePixels(atlas, sprite, rect) {
  let differing = 0;
  let first = null;

  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      const inAtlas = ((rect.y + y) * atlas.width + rect.x + x) * 4;
      const inSprite = (y * sprite.width + x) * 4;
      if (samePixel(atlas.data, inAtlas, sprite.data, inSprite)) continue;
      differing++;
      if (!first) {
        first = {
          x,
          y,
          atlas: colourText(atlas.data, inAtlas),
          sprite: colourText(sprite.data, inSprite),
        };
      }
    }
  }

  return first ? { ...first, differing, total: rect.width * rect.height } : null;
}

/**
 * Two pixels an engine would draw identically.
 *
 * Exact on every visible pixel. The one exception is a fully transparent one:
 * alpha 0 hides whatever RGB sits underneath, no renderer can tell two of them
 * apart, and a canvas that stores premultiplied colour routinely zeroes those
 * channels on one copy of a sprite and not the other. Comparing them would
 * report a difference nobody could ever see.
 */
function samePixel(one, a, two, b) {
  if (one[a + 3] !== two[b + 3]) return false;
  if (one[a + 3] === 0) return true;
  return one[a] === two[b] && one[a + 1] === two[b + 1] && one[a + 2] === two[b + 2];
}

function differenceText(frame, atlasFile, difference) {
  return (
    `atlas pixels do not match "${frame.file}": first difference at ${atlasFile} ` +
    `(${frame.frame.x + difference.x},${frame.frame.y + difference.y}), which is (${difference.x},${difference.y}) ` +
    `in the frame — atlas has ${difference.atlas}, "${frame.file}" has ${difference.sprite}; ` +
    `${difference.differing} of ${difference.total} px differ`
  );
}

function colourText(data, at) {
  return `rgba(${data[at]},${data[at + 1]},${data[at + 2]},${data[at + 3]})`;
}

/** Every frame rectangle must lie inside the atlas it indexes. */
function atlasProblems(frame, atlas) {
  const problems = [];
  const rect = frame.frame;
  if (rect.x + rect.width > atlas.width || rect.y + rect.height > atlas.height) {
    problems.push(
      `frame ${rectText(rect)} extends past the ${atlas.width}x${atlas.height} atlas`,
    );
  }
  return problems;
}

/**
 * The trim triple has to be self-consistent, or an importer restoring the
 * margin will place the sprite wrong: `spriteSourceSize` inside `sourceSize`,
 * `frame` the same size as `spriteSourceSize` (swapped when rotated), and the
 * `trimmed` flag agreeing with whether anything was actually cut.
 */
function trimProblems(frame) {
  const problems = [];
  const box = frame.spriteSourceSize;
  const source = frame.sourceSize;

  if (box.x + box.width > source.width || box.y + box.height > source.height) {
    problems.push(
      `spriteSourceSize ${rectText(box)} does not fit its ${source.width}x${source.height} sourceSize`,
    );
  }

  const expectedWidth = frame.rotated ? box.height : box.width;
  const expectedHeight = frame.rotated ? box.width : box.height;
  if (frame.frame.width !== expectedWidth || frame.frame.height !== expectedHeight) {
    problems.push(
      `frame is ${frame.frame.width}x${frame.frame.height} but spriteSourceSize is ` +
        `${box.width}x${box.height}${frame.rotated ? ' (rotated, so they should be swapped)' : ''}`,
    );
  }

  const fills = box.x === 0 && box.y === 0 && box.width === source.width && box.height === source.height;
  if (frame.trimmed === fills) {
    problems.push(
      frame.trimmed
        ? 'trimmed is true but spriteSourceSize covers the whole sourceSize — nothing was cut'
        : `trimmed is false but spriteSourceSize ${rectText(box)} does not cover the whole ` +
          `${source.width}x${source.height} sourceSize`,
    );
  }

  return problems;
}

/** Two frames sharing atlas pixels means one of them draws the other's content. */
function checkOverlaps(manifest, report) {
  report.section('atlas layout');

  const problems = [];
  for (let a = 0; a < manifest.frames.length; a++) {
    for (let b = a + 1; b < manifest.frames.length; b++) {
      const one = manifest.frames[a];
      const two = manifest.frames[b];
      if (rectsOverlap(one.frame, two.frame)) {
        problems.push(
          `"${one.name}" ${rectText(one.frame)} overlaps "${two.name}" ${rectText(two.frame)}`,
        );
      }
    }
  }

  report.check('no two frames overlap', problems.length === 0, problems);
}

function rectsOverlap(a, b) {
  return (
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  );
}

/** `pivot` is normalised frame space, so both axes must be within 0..1. */
function pivotProblems(frame) {
  const problems = [];
  for (const axis of ['x', 'y']) {
    const value = frame.pivot[axis];
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      problems.push(`pivot.${axis} = ${value} is outside 0..1 (pivot is normalised frame space)`);
    }
  }
  return problems;
}

function checkArchiveHygiene(entries, manifest, report) {
  report.section('archive hygiene');

  const referenced = new Set([manifest.atlas.file, ...manifest.frames.map((frame) => frame.file)]);
  const orphans = entries.filter((entry) => entry !== MANIFEST_ENTRY && !referenced.has(entry));
  report.check(
    'every archive entry is referenced',
    orphans.length === 0,
    orphans.map((entry) => `"${entry}" is in the archive but no frame points at it`),
  );

  const duplicateFiles = duplicates(manifest.frames.map((frame) => frame.file));
  report.check(
    'frame files are unique',
    duplicateFiles.length === 0,
    duplicateFiles.map((file) => `two or more frames claim "${file}"`),
  );

  const duplicateNames = duplicates(manifest.frames.map((frame) => frame.name));
  report.check(
    'frame names are unique',
    duplicateNames.length === 0,
    duplicateNames.map((name) => `two or more frames are named "${name}"`),
  );

  const outside = manifest.frames.filter(
    (frame) =>
      frame.sourceFrame.x + frame.sourceFrame.width > manifest.source.width ||
      frame.sourceFrame.y + frame.sourceFrame.height > manifest.source.height,
  );
  report.check(
    'source regions fit the sheet',
    outside.length === 0,
    outside.map(
      (frame) =>
        `"${frame.name}" sourceFrame ${rectText(frame.sourceFrame)} extends past the ` +
        `${manifest.source.width}x${manifest.source.height} source (padding at the sheet edge?)`,
    ),
    /* warnOnly */ true,
  );
}

// ── PNG ───────────────────────────────────────────────────────────────────

/** Samples per pixel for each PNG colour type. Anything else is unsupported. */
const PNG_SAMPLES = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decode a PNG into 8-bit RGBA.
 *
 * Enough of the format to read what any canvas encoder emits, and then some:
 * bit depth 8 or 16, colour types 0 (grey), 2 (RGB), 3 (palette), 4 (grey and
 * alpha) and 6 (RGBA), all five row filters, `tRNS` transparency. 16-bit
 * samples are reduced to their high byte, which is what a texture upload does.
 * Interlaced and sub-byte depths throw with the reason: an atlas this cannot
 * read is an atlas nothing has verified, and saying so is the honest answer.
 *
 * Written out here rather than imported from `test/support/png.ts` because this
 * script must run under a bare `node tools/reference-adapter.mjs <archive.zip>`
 * with no TypeScript in the loop, as a downstream importer would.
 */
function decodePng(buffer) {
  if (buffer.length < 8) throw new Error(`only ${buffer.length} bytes, too short to be a PNG`);
  for (let index = 0; index < PNG_SIGNATURE.length; index++) {
    if (buffer[index] !== PNG_SIGNATURE[index]) throw new Error('bad PNG signature');
  }

  let header = null;
  let palette = null;
  let transparency = null;
  const parts = [];
  let offset = 8;

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (data.length < length) throw new Error(`truncated ${type} chunk`);

    if (type === 'IHDR') header = readPngHeader(data);
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') transparency = data;
    else if (type === 'IDAT') parts.push(data);
    else if (type === 'IEND') break;

    offset += length + 12;
  }

  if (!header) throw new Error('no IHDR chunk');
  if (parts.length === 0) throw new Error('no IDAT chunk');
  if (header.colourType === 3 && !palette) throw new Error('palette image with no PLTE chunk');

  const { width, height, depth, samples } = header;
  const bytesPerSample = depth / 8;
  const bytesPerPixel = samples * bytesPerSample;
  const stride = width * bytesPerPixel;

  const raw = inflateSync(Buffer.concat(parts));
  const needed = (stride + 1) * height;
  if (raw.length < needed) {
    throw new Error(`IDAT holds ${raw.length} bytes of pixel data, ${needed} needed for ${width}x${height}`);
  }

  const out = new Uint8Array(width * height * 4);
  const line = new Uint8Array(stride);
  const previous = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let index = 0; index < stride; index++) {
      const value = raw[rowStart + 1 + index];
      const left = index >= bytesPerPixel ? line[index - bytesPerPixel] : 0;
      const up = previous[index];
      const upLeft = index >= bytesPerPixel ? previous[index - bytesPerPixel] : 0;
      line[index] = unfilter(filter, value, left, up, upLeft);
    }
    writeRgbaRow(out, y, line, header, palette, transparency);
    previous.set(line);
  }

  return { width, height, data: out };
}

function readPngHeader(data) {
  if (data.length < 13) throw new Error('truncated IHDR chunk');
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const depth = data[8];
  const colourType = data[9];
  const interlace = data[12];

  if (width === 0 || height === 0) throw new Error(`IHDR declares a ${width}x${height} image`);
  if (interlace !== 0) throw new Error('interlaced PNGs are not supported');
  if (depth !== 8 && depth !== 16) {
    throw new Error(`unsupported bit depth ${depth} (this adapter reads 8 and 16)`);
  }
  const samples = PNG_SAMPLES[colourType];
  if (!samples) throw new Error(`unsupported colour type ${colourType}`);
  if (colourType === 3 && depth !== 8) throw new Error(`palette images must be 8-bit here, not ${depth}`);

  return { width, height, depth, colourType, samples };
}

/**
 * Expand one unfiltered scanline into the RGBA output buffer.
 *
 * 16-bit samples keep their high byte — the same reduction a texture upload
 * performs, and the only one that keeps this comparison in 8-bit space.
 */
function writeRgbaRow(out, y, line, header, palette, transparency) {
  const { width, depth, colourType, samples } = header;
  const step = depth / 8;
  const pixel = samples * step;

  for (let x = 0; x < width; x++) {
    const to = (y * width + x) * 4;
    const from = x * pixel;

    if (colourType === 0 || colourType === 4) {
      const grey = line[from];
      out[to] = grey;
      out[to + 1] = grey;
      out[to + 2] = grey;
      out[to + 3] = colourType === 4 ? line[from + step] : greyAlpha(grey, depth, transparency);
    } else if (colourType === 2 || colourType === 6) {
      const r = line[from];
      const g = line[from + step];
      const b = line[from + step * 2];
      out[to] = r;
      out[to + 1] = g;
      out[to + 2] = b;
      out[to + 3] = colourType === 6 ? line[from + step * 3] : rgbAlpha(r, g, b, depth, transparency);
    } else {
      const index = line[from];
      out[to] = palette[index * 3] ?? 0;
      out[to + 1] = palette[index * 3 + 1] ?? 0;
      out[to + 2] = palette[index * 3 + 2] ?? 0;
      out[to + 3] = transparency && index < transparency.length ? transparency[index] : 255;
    }
  }
}

/** `tRNS` for greyscale is one 16-bit sample: the shade that is transparent. */
function greyAlpha(grey, depth, transparency) {
  if (!transparency || transparency.length < 2 || depth !== 8) return 255;
  return transparency.readUInt16BE(0) === grey ? 0 : 255;
}

/** `tRNS` for truecolour is three 16-bit samples: the colour that is transparent. */
function rgbAlpha(r, g, b, depth, transparency) {
  if (!transparency || transparency.length < 6 || depth !== 8) return 255;
  const clear =
    transparency.readUInt16BE(0) === r &&
    transparency.readUInt16BE(2) === g &&
    transparency.readUInt16BE(4) === b;
  return clear ? 0 : 255;
}

function unfilter(filter, value, left, up, upLeft) {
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

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ── Ajv error formatting ──────────────────────────────────────────────────

function describeError(error) {
  const path = error.instancePath === '' ? '(root)' : error.instancePath;
  const message = error.message ?? 'is invalid';
  switch (error.keyword) {
    case 'required':
      return `${path}: missing required property "${error.params.missingProperty}"`;
    case 'additionalProperties':
      return `${path}: unexpected property "${error.params.additionalProperty}" (the manifest schema is closed)`;
    case 'enum':
      return `${path}: ${message} (${JSON.stringify(error.params.allowedValues)})`;
    case 'const':
      return `${path}: ${message} (${JSON.stringify(error.params.allowedValue)})`;
    default:
      return `${path}: ${message}`;
  }
}

// ── Reporting ─────────────────────────────────────────────────────────────

class Report {
  constructor(archivePath) {
    this.problems = [];
    this.warnings = [];
    this.frameCount = 0;
    this.lines = [];
    /** Set when the archive could not be opened at all — the documented exit 2. */
    this.unreadable = false;
    this.write('sprite-segmenter reference adapter');
    this.write(`archive: ${archivePath}`);
    this.write('');
  }

  write(line) {
    this.lines.push(line);
  }

  /** A numbered pipeline step. `detail === null` means the step failed. */
  step(title, detail, ...problems) {
    const padded = `${title} `.padEnd(34, '.');
    if (detail === null || problems.length > 0) {
      this.write(`  ${padded} FAIL`);
      for (const problem of problems) {
        this.write(`      ${problem}`);
        this.problems.push(`${title}: ${problem}`);
      }
      if (problems.length === 0) this.problems.push(title);
    } else {
      this.write(`  ${padded} ok   ${detail}`);
    }
  }

  note(text) {
    this.write(`      ${text}`);
  }

  /** Something an importer should know about but that is not a failure. */
  warn(text) {
    this.write(`      warn: ${text}`);
    this.warnings.push(text);
  }

  section(title) {
    this.write('');
    this.write(`  ${title}`);
  }

  /** One frame line, with any problems indented beneath it. */
  frame(label, file, size, problems) {
    this.frameCount++;
    const status = problems.length === 0 ? 'ok  ' : 'FAIL';
    this.write(`    ${status} ${label.padEnd(28)} ${file.padEnd(34)} ${size}`);
    for (const problem of problems) {
      this.write(`         -> ${problem}`);
      this.problems.push(`${label}: ${problem}`);
    }
  }

  check(title, passed, problems, warnOnly = false) {
    const padded = `${title} `.padEnd(36, '.');
    if (passed) {
      this.write(`    ${padded} ok`);
      return;
    }
    this.write(`    ${padded} ${warnOnly ? 'warn' : 'FAIL'}`);
    for (const problem of problems) {
      this.write(`         -> ${problem}`);
      if (warnOnly) this.warnings.push(problem);
      else this.problems.push(`${title}: ${problem}`);
    }
  }

  listEntries(entries) {
    this.write('');
    this.write('  archive contains:');
    for (const entry of entries) this.write(`    ${entry}`);
  }

  /**
   * The archive could not be opened at all — a different answer from "it opened
   * and failed a check", and the one the header documents as exit 2. A caller
   * distinguishing the two can tell "your build is broken" from "your path is".
   */
  fatal(message) {
    this.write(`  FAIL ${message}`);
    this.problems.push(message);
    this.unreadable = true;
  }

  finish() {
    this.write('');
    if (this.warnings.length > 0) {
      this.write(`  ${this.warnings.length} warning(s) — not fatal, but worth a look.`);
    }
    if (this.problems.length === 0) {
      this.write(`RESULT: PASS — ${this.frameCount} frame(s) checked, 0 problems`);
      process.stdout.write(`${this.lines.join('\n')}\n`);
      process.exit(EXIT_OK);
    }

    this.write(`RESULT: FAIL — ${this.frameCount} frame(s) checked, ${this.problems.length} problem(s)`);
    this.write('');
    this.problems.forEach((problem, index) => {
      this.write(`  ${String(index + 1).padStart(2)}. ${problem}`);
    });
    process.stdout.write(`${this.lines.join('\n')}\n`);
    process.exit(this.unreadable ? EXIT_UNREADABLE : EXIT_INVALID);
  }
}

// ── Small helpers ─────────────────────────────────────────────────────────

function rectText(rect) {
  return `${rect.width}x${rect.height}@${rect.x},${rect.y}`;
}

function duplicates(values) {
  const seen = new Set();
  const repeated = new Set();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated];
}

// Started last: `Report` is a class declaration, so it is in its temporal dead
// zone until the module body has finished evaluating.
main().catch((error) => {
  process.stderr.write(`\nreference-adapter: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(EXIT_UNREADABLE);
});
