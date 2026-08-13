/**
 * The corpus, end to end — TARGET.md outcome 1's P0 evidence row:
 *
 *   "Corpus ≥10 sheets (grid, ragged, AI-gen, pre-cut, fringed) end to end;
 *    manifests schema-validated, adapter-loaded. Pass: every sheet correct via
 *    in-app edits; manifests validate and load unedited."
 *
 * The eleven sheets in `test/fixtures/` were generated for exactly this and,
 * until now, nothing read them. This file decodes each one (node has no
 * `createImageBitmap`, so `test/support/png.ts` inverts the generator's own
 * encoder), runs the real detection passes, applies any correction a user would
 * have to make *through the real command layer and store*, builds the manifest
 * with the real builder, writes a real archive through the real exporter, and
 * hands that archive to `tools/reference-adapter.mjs` as a subprocess — a
 * downstream importer that has only the ZIP and the published schema.
 *
 * Two describes, deliberately:
 *
 *   1. detection — what the pipeline finds at default options, against a count
 *      derived from the generator's layout (`test/support/corpusLayout.ts`).
 *      A failure here is a mis-detection, and it is meant to be visible rather
 *      than absorbed into the expectation.
 *   2. round trip — the same sheets after the correction a user must make,
 *      through to adapter exit 0. The correction each sheet needs is named in
 *      its test title; that list is the answer to "is every sheet correctable
 *      in-app?".
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_OPTIONS, type Rect, type SpriteData, type SpriteRegion } from '../src/core/contracts';
import { exportArchive } from '../src/core/export/zip';
import { sha256Hex } from '../src/core/hash';
import { cropPixels, type PixelBuffer } from '../src/core/imageOps';
import { buildManifest } from '../src/core/manifest/build';
import { validateManifest } from '../src/core/manifest/schema';
import { removeBackground } from '../src/core/processors/bgRemover';
import { sliceSprites } from '../src/core/processors/slicer';
import {
  buildAddRegionCommand,
  buildSplitCommand,
  createSprite,
  deleteSprite,
  type CropFulfiller,
} from '../src/state/commands';
import { createInitialState, createStore, type Store } from '../src/state/store';
import { installCanvasShim, shimBitmap } from './support/canvasShim';
import { CORPUS, clusterIndices } from './support/corpusLayout';
import { decodePng } from './support/png';

const FIXTURE_DIR = join(process.cwd(), 'test', 'fixtures');

/** The app's own defaults. A corpus run tuned per sheet would prove nothing. */
const REMOVAL_OPTIONS = {
  tolerance: DEFAULT_OPTIONS.backgroundTolerance,
  edgeTrim: DEFAULT_OPTIONS.edgeTrim,
  innerStroke: DEFAULT_OPTIONS.innerStroke,
  removeEnclosedBackground: DEFAULT_OPTIONS.removeEnclosedBackground,
};

const SLICE_OPTIONS = {
  minSpriteSize: DEFAULT_OPTIONS.minSpriteSize,
  mergeGap: DEFAULT_OPTIONS.mergeGap,
  padding: DEFAULT_OPTIONS.padding,
};

/**
 * Export at 1×. `auto` is the shipped default, but it is the scaler's decision
 * and the scaler has its own tests; holding it fixed keeps a failure here
 * attributable to detection, the manifest or the archive.
 */
const EXPORT_SCALE = 1;

// ── Detection, once per sheet ─────────────────────────────────────────────

interface Detection {
  sheet: PixelBuffer;
  /** Post-background-removal pixels — what every crop is taken from. */
  cleaned: PixelBuffer;
  regions: SpriteRegion[];
  hash: string;
}

const detections = new Map<string, Promise<Detection>>();

function detect(file: string): Promise<Detection> {
  const existing = detections.get(file);
  if (existing) return existing;

  const run = (async (): Promise<Detection> => {
    const bytes = readFileSync(join(FIXTURE_DIR, file));
    const sheet = decodePng(bytes);
    const cleaned = await removeBackground(sheet, REMOVAL_OPTIONS);
    const regions = await sliceSprites(cleaned, SLICE_OPTIONS);
    return { sheet, cleaned, regions, hash: await sha256Hex(bytes) };
  })();

  detections.set(file, run);
  return run;
}

// ── In-app corrections ────────────────────────────────────────────────────

/** Re-crop a rectangle from the cleaned sheet — the UI's `cropFulfiller`. */
function fulfiller(cleaned: PixelBuffer): CropFulfiller {
  return (request) => {
    const { rect } = request;
    const buffer = cropPixels(cleaned, rect.x, rect.y, rect.width, rect.height);
    return { bitmap: shimBitmap(buffer), width: buffer.width, height: buffer.height };
  };
}

interface Correction {
  /** Shown in the test title, so the list of required corrections is readable. */
  label: string;
  apply(store: Store, cleaned: PixelBuffer): void;
}

/**
 * `close-neighbours.png` — the default 4 px merge gap fuses the two blocks that
 * sit 4 px apart, which is what the sheet was drawn to provoke. The user's fix
 * is the region overlay's `S`: a vertical split at the region's midpoint, which
 * lands in the 4 px gutter.
 */
const SPLIT_THE_FUSED_PAIR: Correction = {
  label: 'one vertical split (S)',
  apply(store, cleaned) {
    const widest = [...store.getState().sprites].sort(
      (a, b) => b.region.width - a.region.width,
    )[0];
    if (!widest) throw new Error('nothing to split');
    // Exactly what `RegionEditor.splitFocused` computes: the midpoint.
    const at = Math.round(widest.region.x + widest.region.width / 2);
    const command = buildSplitCommand(store.getState(), widest.id, 'vertical', at, fulfiller(cleaned));
    if (!command) throw new Error('split produced no command');
    store.dispatch(command);
  },
};

/**
 * `edge-touching.png` — detection returns one region covering the whole sheet,
 * because two of the four corner patches the background sampler reads are
 * *inside* sprites (see the detection test). Nothing can be split or merged
 * back into three sprites, so the user deletes the bogus region and draws the
 * three sprites by hand (`Delete`, then `A`/drag ×3).
 *
 * Geometry only: the crops still carry the background, because no exposed
 * control can remove it on this sheet. See the detection test for why.
 */
const REDRAW_BY_HAND: Correction = {
  label: 'delete the whole-sheet region and draw 3 by hand (A ×3), background still in the crops',
  apply(store, cleaned) {
    for (const sprite of store.getState().sprites) store.dispatch(deleteSprite(sprite.id));
    const drawn: Rect[] = [
      { x: 0, y: 0, width: 40, height: 40 },
      { x: 60, y: 40, width: 41, height: 41 },
      { x: 120, y: 80, width: 40, height: 40 },
    ];
    for (const rect of drawn) {
      const command = buildAddRegionCommand(store.getState(), rect, fulfiller(cleaned));
      if (!command) throw new Error('add region produced no command');
      store.dispatch(command);
    }
  },
};

const CORRECTIONS: Readonly<Record<string, Correction>> = {
  'close-neighbours.png': SPLIT_THE_FUSED_PAIR,
  'edge-touching.png': REDRAW_BY_HAND,
};

/**
 * Sheets detection gets wrong that no in-app edit puts right. They still round
 * trip below — the archive is valid — but the frames in it are the wrong
 * frames, which is TARGET.md outcome 1's fail line, not its pass line.
 */
const NOT_CORRECTABLE: Readonly<Record<string, string>> = {
  'large-1024.png':
    'NOT correctable in-app: over-merged into one 266×356 region holding 6 unrelated ' +
    'clusters, and the only split the UI offers cuts at the midpoint',
};

// ── Export helpers ────────────────────────────────────────────────────────

function spritesFor(detection: Detection, baseName: string): SpriteData[] {
  const pad = String(detection.regions.length).length;
  return detection.regions.map((region, index) =>
    createSprite({
      id: region.id,
      name: `${baseName}_${String(index + 1).padStart(pad, '0')}`,
      region,
      crop: {
        bitmap: shimBitmap(
          cropPixels(detection.cleaned, region.x, region.y, region.width, region.height),
        ),
        width: region.width,
        height: region.height,
      },
    }),
  );
}

/** Run the published adapter over an archive; returns its report and exit code. */
function runAdapter(bytes: Buffer): { code: number; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sprite-corpus-'));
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

function outsideSheet(region: SpriteRegion, sheet: PixelBuffer): boolean {
  return (
    region.x < 0 ||
    region.y < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    region.x + region.width > sheet.width ||
    region.y + region.height > sheet.height
  );
}

function rectText(rect: Rect): string {
  return `${rect.width}x${rect.height}@${rect.x},${rect.y}`;
}

function contains(region: Rect, shape: Rect): boolean {
  return (
    shape.x >= region.x &&
    shape.y >= region.y &&
    shape.x + shape.width <= region.x + region.width &&
    shape.y + shape.height <= region.y + region.height
  );
}

// ── Detection ─────────────────────────────────────────────────────────────

describe('corpus — detection at default options', () => {
  for (const sheet of CORPUS) {
    it(
      `${sheet.file}: ${sheet.sprites} sprites — ${sheet.derivation}`,
      async () => {
        const detection = await detect(sheet.file);

        // Padding must clamp at the sheet edge rather than overflow it; the
        // adapter only warns about this, so it is asserted here.
        for (const region of detection.regions) {
          expect(
            outsideSheet(region, detection.sheet),
            `region ${rectText(region)} falls outside the ${detection.sheet.width}×${detection.sheet.height} sheet`,
          ).toBe(false);
        }

        // A region may only hold shapes that are near each other. Computed
        // first so the count assertion below can name the mechanism when
        // merging has reached through empty space rather than across a gap.
        const shapes = sheet.shapes;
        const clusters = shapes ? clusterIndices(shapes, SLICE_OPTIONS.mergeGap) : [];
        const fused = (shapes ?? [])
          .map((shape, index) => ({ shape, cluster: clusters[index] ?? index }))
          .reduce<{ region: SpriteRegion; groups: Set<number> }[]>((rows, entry) => {
            for (const region of detection.regions) {
              if (!contains(region, entry.shape)) continue;
              const row = rows.find((candidate) => candidate.region === region);
              if (row) row.groups.add(entry.cluster);
              else rows.push({ region, groups: new Set([entry.cluster]) });
            }
            return rows;
          }, [])
          .filter((row) => row.groups.size > 1);

        const fusionNote = fused.length
          ? ` — ${fused.length} region(s) fuse shapes that are not within ${SLICE_OPTIONS.mergeGap} px of ` +
            `one another (${fused.map((row) => `${rectText(row.region)} holds ${row.groups.size} groups`).join(', ')})`
          : '';

        expect(
          detection.regions.length,
          `${sheet.file}: expected ${sheet.sprites} sprites (${sheet.derivation}), ` +
            `detection found ${detection.regions.length}` +
            (detection.regions.length <= 8 ? `: ${detection.regions.map(rectText).join(' ')}` : '') +
            fusionNote,
        ).toBe(sheet.sprites);

        expect(fused.map((row) => rectText(row.region))).toEqual([]);
      },
      120_000,
    );
  }

  it(
    'every shape the large sheet paints ends up inside exactly one region',
    async () => {
      const sheet = CORPUS.find((entry) => entry.file === 'large-1024.png');
      const shapes = sheet?.shapes ?? [];
      expect(shapes).toHaveLength(64);

      const { regions } = await detect('large-1024.png');
      // No shape is lost, and none is cut across two regions.
      for (const shape of shapes) {
        const covering = regions.filter((region) => contains(region, shape));
        expect(covering.length, `shape ${rectText(shape)} is covered by ${covering.length} regions`).toBe(1);
      }

      // And no region is empty — one covering no shape would mean detection
      // invented a sprite out of background noise.
      for (const region of regions) {
        const held = shapes.filter((shape) => contains(region, shape)).length;
        expect(held, `region ${rectText(region)} contains no generated shape`).toBeGreaterThan(0);
      }
    },
    120_000,
  );

  /**
   * Root cause for `edge-touching.png`, pinned so the correction below can be
   * deleted the day it is fixed.
   *
   * `sampleBackgroundColor` takes the median of the four corner patches *per
   * channel*. On this sheet two opposite corners are covered by sprites, so
   * each channel's median can come from a different corner and the result is a
   * colour that exists nowhere on the sheet: rgb(126,92,76), against a real
   * background of rgb(26,28,34). Every flood-fill seed then fails its own
   * tolerance test and nothing is erased at all.
   *
   * It is not correctable from the UI either: reaching the true background from
   * that sampled colour needs a tolerance of 126, and the slider stops at 120 —
   * and at 120 the top-left sprite (a distance of 88) would be erased first.
   */
  it('edge-touching.png: the corner sampler returns a colour that is on no pixel of the sheet', async () => {
    const { sheet, cleaned } = await detect('edge-touching.png');

    // A pixel that is unambiguously background — above the disc, right of the
    // top-left block — comes through the whole pass untouched.
    const at = (x: number, y: number): number[] => {
      const index = (y * cleaned.width + x) * 4;
      return [
        cleaned.data[index] ?? -1,
        cleaned.data[index + 1] ?? -1,
        cleaned.data[index + 2] ?? -1,
        cleaned.data[index + 3] ?? -1,
      ];
    };
    expect(at(80, 20)).toEqual([26, 28, 34, 255]);

    // Nothing was removed: every pixel of a 160×120 sheet is still opaque.
    let opaque = 0;
    for (let index = 3; index < cleaned.data.length; index += 4) {
      if ((cleaned.data[index] ?? 0) > 10) opaque++;
    }
    expect(opaque).toBe(sheet.width * sheet.height);
  }, 120_000);
});

// ── Round trip ────────────────────────────────────────────────────────────

describe('corpus — round trip to an adapter-loaded archive', () => {
  beforeAll(() => {
    // The exporter is browser code; this is the smallest real canvas it needs.
    installCanvasShim();
  });

  for (const sheet of CORPUS) {
    const correction = CORRECTIONS[sheet.file];
    const uncorrectable = NOT_CORRECTABLE[sheet.file];
    const title = correction
      ? `${sheet.file} — after ${correction.label} — ${sheet.sprites} frames the adapter accepts`
      : uncorrectable
        ? `${sheet.file} — ${uncorrectable} — the archive still validates`
        : `${sheet.file} — as detected — exports an archive the adapter accepts`;

    it(
      title,
      async () => {
        const detection = await detect(sheet.file);
        const baseName = sheet.file.replace(/\.png$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');

        const store = createStore({
          ...createInitialState(),
          source: {
            name: sheet.file,
            width: detection.sheet.width,
            height: detection.sheet.height,
            hash: detection.hash,
            // The command layer only reads the source's dimensions; pixels come
            // from the fulfiller, exactly as they do in the UI.
            bitmap: { width: detection.sheet.width, height: detection.sheet.height } as ImageBitmap,
          },
          sprites: spritesFor(detection, baseName),
        });

        correction?.apply(store, detection.cleaned);

        const sprites = store.getState().sprites;
        // A corrected sheet must reach the derived count; an uncorrected one
        // carries whatever detection found — its accuracy is the other
        // describe's business, and this one is about the archive.
        expect(
          sprites.length,
          `${sheet.file}: after ${correction ? correction.label : 'no correction'}`,
        ).toBe(correction ? sheet.sprites : detection.regions.length);

        const manifest = await buildManifest({
          sprites: sprites.map((sprite) => ({ sprite, scale: EXPORT_SCALE })),
          source: {
            name: sheet.file,
            width: detection.sheet.width,
            height: detection.sheet.height,
            hash: detection.hash,
          },
          options: DEFAULT_OPTIONS,
          scale: EXPORT_SCALE,
        });

        const validation = validateManifest(manifest);
        expect(validation.valid ? '' : validation.errors.join(' | ')).toBe('');
        expect(manifest.frames).toHaveLength(sprites.length);

        const blob = await exportArchive({ sprites, manifest, scale: EXPORT_SCALE });
        const bytes = Buffer.from(await blob.arrayBuffer());

        const { code, output } = runAdapter(bytes);
        expect(code, output).toBe(0);
      },
      120_000,
    );
  }
});
