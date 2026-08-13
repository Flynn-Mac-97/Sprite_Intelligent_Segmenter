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
 *   3. the atlas PNG exists and its real pixel size matches `atlas`;
 *   4. for every frame: `frame` lies inside the atlas, the standalone PNG at
 *      `frames[].file` exists and matches `frame`'s dimensions,
 *      `spriteSourceSize` lies inside `sourceSize`, `frame`'s dimensions agree
 *      with `spriteSourceSize` (swapped when `rotated`), `trimmed` agrees with
 *      the offsets, and `pivot` is within 0..1;
 *   5. no two frames overlap in the atlas;
 *   6. names and files are unique, and nothing in the archive is orphaned.
 *
 * Deliberately standalone: it reads the schema from disk and re-implements the
 * error formatting rather than importing the app's TypeScript, so it keeps
 * working as an acceptance check even if the app does not build.
 *
 * Exit codes: 0 all checks passed, 1 the archive failed a check, 2 the archive
 * could not be read at all.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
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

  await checkAtlas(zip, manifest, report);
  await checkFrames(zip, manifest, report);
  checkOverlaps(manifest, report);
  checkArchiveHygiene(entries, manifest, report);

  return report.finish();
}

/** The atlas is the whole point of the archive: it must exist and be the size claimed. */
async function checkAtlas(zip, manifest, report) {
  const entry = zip.file(manifest.atlas.file);
  if (!entry) {
    report.step('atlas present', null, `"${manifest.atlas.file}" is not in the archive`);
    return;
  }

  const png = await entry.async('nodebuffer');
  const size = readPngSize(png);
  if (!size) {
    report.step('atlas present', null, `"${manifest.atlas.file}" is not a PNG (${png.length} bytes)`);
    return;
  }
  if (size.width !== manifest.atlas.width || size.height !== manifest.atlas.height) {
    report.step(
      'atlas present',
      null,
      `manifest says the atlas is ${manifest.atlas.width}x${manifest.atlas.height}, ` +
        `"${manifest.atlas.file}" is ${size.width}x${size.height}`,
    );
    return;
  }
  report.step('atlas present', `${size.width}x${size.height}, ${(png.length / 1024).toFixed(1)} KiB`);
}

async function checkFrames(zip, manifest, report) {
  report.section(`frames (${manifest.frames.length})`);

  for (let index = 0; index < manifest.frames.length; index++) {
    const frame = manifest.frames[index];
    const label = `frames[${index}] "${frame.name}"`;
    const problems = [];

    const entry = zip.file(frame.file);
    let dimensions = null;
    if (!entry) {
      problems.push(`file "${frame.file}" is not in the archive`);
    } else {
      const png = await entry.async('nodebuffer');
      dimensions = readPngSize(png);
      if (!dimensions) {
        problems.push(`file "${frame.file}" is not a PNG (bad signature or truncated IHDR, ${png.length} bytes)`);
      } else if (dimensions.width !== frame.frame.width || dimensions.height !== frame.frame.height) {
        problems.push(
          `size mismatch: the atlas rectangle is ${frame.frame.width}x${frame.frame.height}, ` +
            `"${frame.file}" is ${dimensions.width}x${dimensions.height}`,
        );
      }
    }

    for (const problem of atlasProblems(frame, manifest.atlas)) problems.push(problem);
    for (const problem of trimProblems(frame)) problems.push(problem);
    for (const problem of pivotProblems(frame)) problems.push(problem);

    const shown = dimensions ? `${dimensions.width}x${dimensions.height}` : '-';
    report.frame(label, rectText(frame.frame), shown, problems);
  }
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

/**
 * Read width and height from the IHDR chunk. Cheap and dependency-free: the
 * first 8 bytes are the signature, then a 4-byte length, `IHDR`, then two
 * big-endian uint32s.
 */
function readPngSize(buffer) {
  if (buffer.length < 24) return null;
  for (let index = 0; index < PNG_SIGNATURE.length; index++) {
    if (buffer[index] !== PNG_SIGNATURE[index]) return null;
  }
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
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

  fatal(message) {
    this.write(`  FAIL ${message}`);
    this.problems.push(message);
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
    process.exit(EXIT_INVALID);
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
