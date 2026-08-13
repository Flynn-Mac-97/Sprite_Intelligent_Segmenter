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
 *   1. detection — what the pipeline finds at default options, against counts
 *      derived from the generator's layout (`test/support/corpusLayout.ts`),
 *      plus the merge contract: the regions returned must be the connected
 *      components grouped by the published `mergeGap` rule, and nothing else.
 *      A failure here is a mis-detection, and it is meant to be visible rather
 *      than absorbed into the expectation.
 *   2. round trip — the same sheets after the correction a user must make,
 *      through to adapter exit 0. The correction each sheet needs is named in
 *      its test title; that list is the answer to "is every sheet correctable
 *      in-app?". One sheet needs one, and it is a boundary case by design.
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
import { removeBackground, sampleBackgroundColor } from '../src/core/processors/bgRemover';
import { sliceSprites } from '../src/core/processors/slicer';
import { buildSplitCommand, createSprite, type CropFulfiller } from '../src/state/commands';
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
  /**
   * The same sheet sliced with merging switched off: one box per connected
   * component, unpadded. Connected-component labelling has no tuning and no
   * judgement in it — it is a fact about the pixels — which is what makes it a
   * fair input for deriving what the merge stage should then produce.
   */
  components: SpriteRegion[];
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
    const components = await sliceSprites(cleaned, {
      ...SLICE_OPTIONS,
      mergeGap: 0,
      padding: 0,
    });
    return { sheet, cleaned, regions, components, hash: await sha256Hex(bytes) };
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
 * One entry today. `edge-touching.png` used to need a full delete-and-redraw
 * because the background sampler failed on it; that is fixed, and the sheet now
 * detects cleanly — see the sampler test below, which guards the fix.
 */
const CORRECTIONS: Readonly<Record<string, Correction>> = {
  'close-neighbours.png': SPLIT_THE_FUSED_PAIR,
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

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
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
      `${sheet.file}: ${plural(sheet.sprites, 'sprite')} — ${sheet.derivation}`,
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

        // A region may only hold shapes that are near each other — checked
        // against the *generator's* geometry rather than the labeller's, and so
        // only meaningful while every shape is its own component. Where seeded
        // shapes overlap into one blob (`large-1024.png`: 64 shapes, 51
        // components) proximity has to be read off the components instead,
        // because the bounding box of a concave union legitimately covers
        // ground none of its shapes occupy. That case is the merge-contract
        // test below.
        const shapes =
          sheet.shapes && sheet.shapes.length === detection.components.length
            ? sheet.shapes
            : undefined;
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
   * The sampler must return a colour that is actually *on* the sheet.
   *
   * REGRESSION NOTE — do not go back to a per-channel median. The previous
   * sampler medianed the four corner patches one channel at a time, which is
   * only a colour when the samples are unimodal. `edge-touching.png` parks a
   * sprite on two opposite corners, so each channel's median came from a
   * different corner and the result was rgb(126,92,76): a colour on no pixel of
   * a sheet whose background is rgb(26,28,34). Every flood-fill seed then
   * failed its own tolerance test, nothing was erased, and detection returned
   * one region covering all 160×120 px. It was not correctable from the UI
   * either — reaching the true background from rgb(126,92,76) needs a tolerance
   * of 126, the slider stops at 120, and at 120 the top-left sprite (a distance
   * of 88) would have been erased first.
   */
  it('edge-touching.png: the sampled background is a colour that is really on the sheet', async () => {
    const { sheet, cleaned, regions } = await detect('edge-touching.png');
    const sampled = sampleBackgroundColor(sheet);

    // 1. It is the background the generator painted.
    expect(sampled).toEqual({ r: 26, g: 28, b: 34 });

    // 2. And it is a real pixel, not an average of two surfaces: the border is
    //    where the sampler looks, so the colour must occur on that border.
    const onBorder = (colour: { r: number; g: number; b: number }): boolean => {
      const read = (x: number, y: number): boolean => {
        const index = (y * sheet.width + x) * 4;
        return (
          sheet.data[index] === colour.r &&
          sheet.data[index + 1] === colour.g &&
          sheet.data[index + 2] === colour.b
        );
      };
      for (let x = 0; x < sheet.width; x++) if (read(x, 0) || read(x, sheet.height - 1)) return true;
      for (let y = 0; y < sheet.height; y++) if (read(0, y) || read(sheet.width - 1, y)) return true;
      return false;
    };
    expect(onBorder(sampled)).toBe(true);

    // 3. So the background comes off — and the three sprites survive it.
    const backgroundAlpha = cleaned.data[(20 * cleaned.width + 80) * 4 + 3] ?? -1;
    expect(backgroundAlpha).toBe(0);
    expect(regions).toHaveLength(3);
    expect(regions.map(rectText)).not.toContain(`${sheet.width}x${sheet.height}@0,0`);

    let opaque = 0;
    for (let index = 3; index < cleaned.data.length; index += 4) {
      if ((cleaned.data[index] ?? 0) > 10) opaque++;
    }
    // Three 40×40-ish sprites, not a whole opaque sheet.
    expect(opaque).toBeGreaterThan(0);
    expect(opaque).toBeLessThan(sheet.width * sheet.height / 2);
  }, 120_000);

  /**
   * The merge stage, specified independently of its implementation.
   *
   * `mergeGap` is documented in `contracts.ts` as an inclusive gap between two
   * *original* boxes, transitively closed — never against a grown union. That
   * is exactly what `clusterIndices` computes, so clustering the components the
   * labeller found says how many regions detection must return, without reading
   * anything off the merge code. This is where `large-1024.png`'s 45 comes from:
   * 51 components, 45 clusters.
   *
   * It replaces an earlier defect: the legacy sweep tested each candidate
   * against the accumulating union rectangle, and on `large-1024.png` grew one
   * 266×356 region holding six clusters up to 300 px apart.
   */
  for (const sheet of CORPUS) {
    it(
      `${sheet.file}: merging groups components by the published rule and nothing else`,
      async () => {
        const { components, regions } = await detect(sheet.file);
        const clusters = clusterIndices(components, SLICE_OPTIONS.mergeGap);
        const expected = new Set(clusters).size;

        expect(
          regions.length,
          `${sheet.file}: ${components.length} components cluster into ${expected} at a ` +
            `${SLICE_OPTIONS.mergeGap} px gap, but detection returned ${regions.length} regions`,
        ).toBe(expected);

        // Cross-check against the table, so a change in either is visible.
        expect(expected).toBe(sheet.sprites);

        // Every component must sit inside the region for its own cluster, and
        // no region may hold components from two clusters.
        for (const region of regions) {
          const held = components
            .map((component, index) => ({ component, cluster: clusters[index] ?? index }))
            .filter((entry) => contains(region, entry.component));
          expect(held.length, `region ${rectText(region)} holds no component`).toBeGreaterThan(0);
          expect(
            new Set(held.map((entry) => entry.cluster)).size,
            `region ${rectText(region)} fuses components from more than one cluster: ` +
              held.map((entry) => rectText(entry.component)).join(' '),
          ).toBe(1);
        }
      },
      120_000,
    );
  }
});

// ── Round trip ────────────────────────────────────────────────────────────

describe('corpus — round trip to an adapter-loaded archive', () => {
  beforeAll(() => {
    // The exporter is browser code; this is the smallest real canvas it needs.
    installCanvasShim();
  });

  for (const sheet of CORPUS) {
    const correction = CORRECTIONS[sheet.file];
    const corrected = sheet.authored ?? sheet.sprites;
    const title = correction
      ? `${sheet.file} — after ${correction.label} — ${plural(corrected, 'frame')} the adapter accepts`
      : `${sheet.file} — as detected — ${plural(sheet.sprites, 'frame')} the adapter accepts`;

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
        ).toBe(correction ? corrected : detection.regions.length);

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
