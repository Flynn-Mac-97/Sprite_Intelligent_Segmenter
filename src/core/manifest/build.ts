/**
 * Manifest construction (TARGET.md outcome 1).
 *
 * Produces the engine-neutral document described by
 * `schema/sprite-manifest.schema.json`: a packed atlas plus the geometry an
 * importer needs to place every sprite. Framework-free and DOM-optional — the
 * only browser API touched is a feature-detected 2D canvas used to read alpha,
 * and callers holding pixels already can skip even that by passing `pixels`.
 *
 * WHY THE MANIFEST TYPES LIVE HERE. `src/core/contracts.ts` declares the
 * version 1 shape (`MANIFEST_VERSION = 1`, `ManifestFrame.trimmed` as a rect,
 * `frame` in source-sheet space) and is the frozen boundary between four
 * workstreams. Version 2 packs an atlas, so `frame` changes coordinate space
 * and `trimmed` becomes a boolean — changes that cannot be made in place
 * without silently reinterpreting fields for every other reader. The v2 types
 * are therefore owned by this module and the version number carries the
 * difference, which is exactly what a versioned manifest is for.
 *
 * Determinism (required by outcome 1's "load unedited" bar):
 *   - frames appear in the order the caller supplied them, and nothing here
 *     iterates an object, Map or Set whose order could vary;
 *   - the packer sorts by explicit total-order keys, index included, so equal
 *     boxes never swap;
 *   - no clock is read — the only timestamp in the document is the one
 *     `GenerationProvenance.createdAt` already carried;
 *   - every number written is rounded to a fixed precision.
 * Building the same input twice therefore yields byte-identical JSON, and
 * exporting it twice yields a byte-identical atlas.
 */

import {
  type GenerationProvenance,
  type ProcessingOptions,
  type Rect,
  type SpriteAlternative,
  type SpriteData,
  type SpriteRegion,
} from '../contracts';

/** Manifest format version this module writes. See the schema for the diff from 1. */
export const ATLAS_MANIFEST_VERSION = 2 as const;

/** Directory the per-sprite PNGs live in inside the export archive. */
export const ARCHIVE_SPRITE_DIR = 'sprites';

/** Archive path of the packed texture. */
export const ATLAS_ENTRY = 'atlas.png';

/** Default `generator` block. Override per build if you vendor this tool. */
export const MANIFEST_GENERATOR: ManifestGenerator = {
  name: 'sprite-intelligent-segmenter',
  version: '0.1.0',
};

/**
 * Transparent pixels left between packed sprites. One is enough to stop a
 * neighbour bleeding in under linear filtering, and costs almost nothing.
 */
export const ATLAS_GUTTER = 1;

/** Alpha strictly greater than this counts as content when measuring trim. */
export const DEFAULT_ALPHA_THRESHOLD = 0;

// ── Manifest shape (version 2) ────────────────────────────────────────────

export interface ManifestGenerator {
  name: string;
  version: string;
}

export interface ManifestSize {
  width: number;
  height: number;
}

export interface ManifestSource {
  name: string;
  width: number;
  height: number;
  hash: string;
}

export interface ManifestAtlas {
  file: string;
  width: number;
  height: number;
}

export interface AtlasFrame {
  name: string;
  /** Standalone PNG for this frame, same pixels as its atlas rectangle. */
  file: string;
  /** Rectangle in ATLAS space. Sized to the trimmed content. */
  frame: Rect;
  /** This packer never rotates, but the field is always written. */
  rotated: boolean;
  /** Whether transparent margin was removed from the written pixels. */
  trimmed: boolean;
  /** Where the trimmed pixels sit inside the untrimmed sprite. */
  spriteSourceSize: Rect;
  /** Untrimmed sprite size, after export scaling. */
  sourceSize: ManifestSize;
  /** Region on the imported sheet. Version 1 called this `frame`. */
  sourceFrame: Rect;
  /** Anchor, normalised over `sourceSize`, origin top-left. */
  pivot: { x: number; y: number };
  scale: number;
  sourceHash: string;
  origin: SpriteRegion['origin'];
  provenance?: GenerationProvenance;
}

export interface AtlasManifest {
  schema: 'sprite-segmenter/manifest';
  version: typeof ATLAS_MANIFEST_VERSION;
  generator: ManifestGenerator;
  source: ManifestSource;
  atlas: ManifestAtlas;
  options: ProcessingOptions;
  frames: AtlasFrame[];
}

// ── Inputs ────────────────────────────────────────────────────────────────

/**
 * Minimal RGBA pixel view. `ImageData` and the pipeline's `PixelBuffer`
 * (`../imageOps`) both satisfy it structurally, so the worker can hand its
 * existing buffers straight over and a node test can build one from a literal.
 * Declared here rather than imported so the manifest builder stays independent
 * of the pipeline's module graph.
 */
export interface PixelView {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray | Uint8Array;
}

/** One sprite's contribution to the manifest. */
export interface ManifestSpriteInput {
  sprite: SpriteData;
  /** Nearest-neighbour factor applied at export time. Defaults to 1. */
  scale?: number;
  /**
   * The UNTRIMMED exported size, i.e. `sourceSize`. Defaults to the active
   * alternative's dimensions with `scale` applied. (`resolveExportPlan` in
   * `../export/zip` produces exactly this.)
   */
  size?: ManifestSize;
  /**
   * Archive-relative PNG path. Defaults to `sprites/<sanitised name>.png`,
   * de-duplicated across the build.
   */
  file?: string;
  /**
   * RGBA pixels of the active alternative, if the caller already has them.
   * When omitted the builder reads them off the alternative's bitmap; when
   * neither is available the frame is reported untrimmed.
   */
  pixels?: PixelView | null;
  /** Overrides the sheet hash for this frame (e.g. an imported alternative). */
  sourceHash?: string;
  /** Overrides the computed pivot. Normalised over `sourceSize`. */
  pivot?: { x: number; y: number };
}

/**
 * A sprite to describe. Pass a bare `SpriteData` when the export is unscaled
 * and the defaults are fine; wrap it in a `ManifestSpriteInput` to supply the
 * export plan, an archive path, pixels or a pivot.
 */
export type ManifestSpriteEntry = ManifestSpriteInput | SpriteData;

export interface BuildManifestInput {
  /** Sprites to export, in the order they should appear in the manifest. */
  sprites: ManifestSpriteEntry[];
  source: ManifestSource;
  options: ProcessingOptions;
  generator?: ManifestGenerator;
  /** Archive path for the packed texture. Defaults to `atlas.png`. */
  atlasFile?: string;
  /**
   * Export scale for entries that do not carry their own. `'auto'` cannot be
   * resolved here — detection needs the pixels and lives in the scaler — so it
   * is recorded as 1; resolve it first with `resolveExportPlan` from
   * `../export/zip` if you want per-sprite detection.
   */
  scale?: number | 'auto';
  /** Alpha strictly greater than this counts as content. 0 by default. */
  alphaThreshold?: number;
}

/** Decimal places every derived number is rounded to before serialisation. */
const PRECISION = 6;

// ── Build ─────────────────────────────────────────────────────────────────

/**
 * Build a manifest and the atlas layout that goes with it.
 *
 * Async because reading pixels off an `ImageBitmap` or `Blob` may require
 * `createImageBitmap`; nothing else here awaits.
 *
 * Throws `AtlasTooLargeError` when the selection cannot be packed inside
 * `MAX_ATLAS_SIDE` on both axes. Nothing is dropped to make it fit: an archive
 * quietly missing a sprite the user selected is a worse outcome than an error
 * naming the two things they can change.
 */
export async function buildManifest(input: BuildManifestInput): Promise<AtlasManifest> {
  const threshold = input.alphaThreshold ?? DEFAULT_ALPHA_THRESHOLD;
  const takenFiles = new Set<string>();
  const takenNames = new Set<string>();

  // Pass one: measure every sprite, because the atlas cannot be laid out until
  // every trimmed size is known.
  const measured: MeasuredSprite[] = [];
  for (const entry of input.sprites) {
    measured.push(await measureSprite(toSpriteInput(entry), input, threshold, takenFiles, takenNames));
  }

  // Pass two: pack, then write each frame against its placement. The names go
  // in so an atlas that cannot fit can say which sprite is the problem — this
  // throws `AtlasTooLargeError` rather than planning a texture nothing can
  // allocate.
  const layout = packAtlas(
    measured.map((item) => item.geometry.spriteSourceSize),
    ATLAS_GUTTER,
    measured.map((item) => item.name),
  );

  const frames: AtlasFrame[] = measured.map((item, index) => {
    const placement = layout.placements[index];
    const box = item.geometry.spriteSourceSize;
    const frame: AtlasFrame = {
      name: item.name,
      file: item.file,
      frame: {
        x: placement?.x ?? 0,
        y: placement?.y ?? 0,
        width: box.width,
        height: box.height,
      },
      rotated: false,
      trimmed: item.geometry.trimmed,
      spriteSourceSize: { ...box },
      sourceSize: { ...item.geometry.sourceSize },
      sourceFrame: item.sourceFrame,
      pivot: { x: clamp01(round(item.pivot.x)), y: clamp01(round(item.pivot.y)) },
      scale: round(item.scale),
      sourceHash: item.sourceHash,
      origin: item.origin,
    };
    if (item.provenance) frame.provenance = item.provenance;
    return frame;
  });

  return {
    schema: 'sprite-segmenter/manifest',
    version: ATLAS_MANIFEST_VERSION,
    generator: input.generator ?? MANIFEST_GENERATOR,
    source: {
      name: input.source.name,
      width: Math.round(input.source.width),
      height: Math.round(input.source.height),
      hash: input.source.hash,
    },
    atlas: {
      file: input.atlasFile ?? ATLAS_ENTRY,
      width: layout.width,
      height: layout.height,
    },
    options: normaliseOptions(input.options),
    frames,
  };
}

interface MeasuredSprite {
  name: string;
  file: string;
  sourceFrame: Rect;
  geometry: FrameGeometry;
  pivot: { x: number; y: number };
  scale: number;
  sourceHash: string;
  origin: SpriteRegion['origin'];
  provenance?: GenerationProvenance;
}

async function measureSprite(
  entry: ManifestSpriteInput,
  input: BuildManifestInput,
  threshold: number,
  takenFiles: Set<string>,
  takenNames: Set<string>,
): Promise<MeasuredSprite> {
  const { sprite } = entry;
  const active = activeAlternative(sprite);
  const sourceFrame = normaliseRect(sprite.region);

  const scale = entry.scale ?? (typeof input.scale === 'number' ? input.scale : 1);
  const pixels = entry.pixels ?? (await readPixelView(active?.bitmap));
  const trim = measureTrim(pixels, {
    width: active?.width ?? sourceFrame.width,
    height: active?.height ?? sourceFrame.height,
  }, threshold);
  const geometry = frameGeometry(trim, scale, entry.size);

  const name = uniqueValue(baseFrameName(sprite.name), takenNames);
  const file = entry.file ?? uniqueValue(`${ARCHIVE_SPRITE_DIR}/${sanitiseFileBase(name)}.png`, takenFiles);
  takenFiles.add(file);

  const measured: MeasuredSprite = {
    name,
    file,
    sourceFrame,
    geometry,
    pivot: entry.pivot ?? defaultPivot(trim),
    scale,
    sourceHash: entry.sourceHash ?? input.source.hash,
    origin: sprite.region.origin,
  };
  const provenance = copyProvenance(active?.provenance);
  if (provenance) measured.provenance = provenance;
  return measured;
}

// ── Trim and geometry ─────────────────────────────────────────────────────

/** Tight opaque bounds in a sprite's OWN pixel grid, plus the grid measured. */
export interface TrimMeasurement {
  /** The pixel grid the bounds are expressed in. */
  width: number;
  height: number;
  /** Tight bounds of the opaque content. Equals the whole grid when untrimmed. */
  trim: Rect;
}

/**
 * Measure the tight opaque bounds of a sprite in its own pixel grid.
 *
 * Falls back to the whole grid when there is nothing to measure (no pixels
 * available), when no pixel is transparent, and when every pixel is
 * transparent. Untrimmed is always the safe answer: the frame is written whole
 * and an importer that ignores trimming sees no change.
 *
 * The export path calls this on the same pixels and asserts it agrees with the
 * manifest, so the crop applied to the bytes can never drift from the geometry
 * describing them.
 */
export function measureTrim(
  pixels: PixelView | null | undefined,
  fallback: ManifestSize,
  alphaThreshold = DEFAULT_ALPHA_THRESHOLD,
): TrimMeasurement {
  const width = pixels && pixels.width > 0 ? pixels.width : Math.max(1, Math.round(fallback.width));
  const height = pixels && pixels.height > 0 ? pixels.height : Math.max(1, Math.round(fallback.height));
  const whole: TrimMeasurement = { width, height, trim: { x: 0, y: 0, width, height } };

  if (!pixels || pixels.width <= 0 || pixels.height <= 0) return whole;
  const data = pixels.data;
  if (data.length < width * height * 4) return whole;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const alpha = data[row + x * 4 + 3] ?? 0;
      if (alpha <= alphaThreshold) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0 || maxY < 0) return whole;
  return {
    width,
    height,
    trim: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
  };
}

export interface FrameGeometry {
  /** Untrimmed size after export scaling. */
  sourceSize: ManifestSize;
  /** Trimmed rect within the untrimmed sprite, export-scaled. */
  spriteSourceSize: Rect;
  trimmed: boolean;
}

/**
 * Convert a trim measurement into the TexturePacker triple.
 *
 * Everything is expressed in export-scaled pixels, because that is the space
 * the atlas lives in. `spriteSourceSize.width/height` are computed with the
 * same rounding the scaler uses, so the crop the exporter produces is exactly
 * the size claimed here; the offset is then clamped so the rect can never
 * escape `sourceSize` on a rounding edge.
 *
 * `size` overrides the untrimmed size, letting a caller reuse the size its
 * export plan already computed rather than have it recomputed here.
 */
export function frameGeometry(
  measurement: TrimMeasurement,
  scale: number,
  size?: ManifestSize,
): FrameGeometry {
  const { width, height, trim } = measurement;
  const sourceSize = size
    ? { width: Math.max(1, Math.round(size.width)), height: Math.max(1, Math.round(size.height)) }
    : scaledSize(width, height, scale);
  const trimmedSize = scaledSize(trim.width, trim.height, scale);
  const boxWidth = Math.min(trimmedSize.width, sourceSize.width);
  const boxHeight = Math.min(trimmedSize.height, sourceSize.height);

  return {
    sourceSize,
    spriteSourceSize: {
      x: clampRange(Math.round(trim.x * scale), 0, sourceSize.width - boxWidth),
      y: clampRange(Math.round(trim.y * scale), 0, sourceSize.height - boxHeight),
      width: boxWidth,
      height: boxHeight,
    },
    trimmed: trim.width !== width || trim.height !== height,
  };
}

/**
 * Default pivot: the bottom-centre of the sprite's opaque content, normalised
 * over the UNTRIMMED sprite (`sourceSize`), origin top-left.
 *
 *   pivot.x = (trim.x + trim.width / 2) / width
 *   pivot.y = (trim.y + trim.height)    / height
 *
 * Bottom-centre because it is the anchor a 2D engine wants by default: it keeps
 * a character's feet on the ground and a prop's base on its tile no matter how
 * much empty space the detector left above the content. Measured on the trimmed
 * content so padding changes do not move the anchor, but normalised over the
 * untrimmed box so the value stays meaningful for an importer that ignores
 * trimming. Computed on the unscaled grid, where export scale cancels out
 * exactly rather than accumulating rounding.
 *
 * y = 1 and x = 0.5 exactly when the content reaches the sprite's bottom edge
 * and is horizontally centred in it.
 */
export function defaultPivot(measurement: TrimMeasurement): { x: number; y: number } {
  const { width, height, trim } = measurement;
  if (width <= 0 || height <= 0) return { x: 0.5, y: 1 };
  return {
    x: (trim.x + trim.width / 2) / width,
    y: (trim.y + trim.height) / height,
  };
}

// ── Atlas packing ─────────────────────────────────────────────────────────

export interface AtlasPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AtlasLayout {
  width: number;
  height: number;
  /** Index-aligned with the boxes passed in. */
  placements: AtlasPlacement[];
}

/**
 * Largest atlas this packer will produce, on EITHER axis.
 *
 * This is a real ceiling, not a preference. An atlas is allocated as a canvas,
 * PNG-encoded and then decoded again by whoever imports it, so its cost is
 * `side² × 4` bytes several times over: 8192² is 256 MiB per copy, which the
 * reference machine (4-core laptop, 16 GB) can just about carry. The previous
 * value, 16384, is 1 GiB per copy and past both what a browser will hand out
 * and `MAX_TEXTURE_SIZE` on a great deal of hardware — a bound nobody could
 * rely on. It also only bounded the packer's candidate WIDTHS: height was
 * whatever the shelves came to, so a dense sheet at 6× export scale planned an
 * atlas no GPU would take and `exportArchive` then tried to allocate it.
 *
 * Both axes are bounded now, and a selection that cannot fit raises
 * `AtlasTooLargeError` rather than being silently truncated or partly dropped.
 */
export const MAX_ATLAS_SIDE = 8192;

/**
 * Raised when a selection cannot be packed inside `MAX_ATLAS_SIDE`.
 *
 * Carries the numbers a caller needs to say something useful, and a message
 * that already names the two ways out — a smaller export scale, or fewer
 * sprites — because the alternatives are the user's, not the code's.
 */
export class AtlasTooLargeError extends Error {
  /** The per-axis cap that was exceeded. */
  readonly limit: number;
  /** Smallest atlas the selection needs, or the offending sprite's own size. */
  readonly required: ManifestSize;

  constructor(message: string, detail: { limit: number; required: ManifestSize }) {
    super(message);
    this.name = 'AtlasTooLargeError';
    this.limit = detail.limit;
    this.required = detail.required;
  }
}

/**
 * Refuse an atlas that cannot be allocated. Shared by the packer and the
 * exporter so a hand-built manifest cannot reach a canvas the packer would
 * never have planned.
 */
export function assertAtlasFits(atlas: ManifestSize, describe = 'This atlas'): void {
  const { width, height } = atlas;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new AtlasTooLargeError(
      `${describe} is ${width}x${height} px, which is not a size anything can be drawn into.`,
      { limit: MAX_ATLAS_SIDE, required: { width, height } },
    );
  }
  if (width > MAX_ATLAS_SIDE || height > MAX_ATLAS_SIDE) {
    throw new AtlasTooLargeError(
      `${describe} is ${width}x${height} px, past the ${MAX_ATLAS_SIDE}x${MAX_ATLAS_SIDE} px limit. ` +
        'Reduce the export scale, or select fewer sprites, and export again.',
      { limit: MAX_ATLAS_SIDE, required: { width, height } },
    );
  }
}

/**
 * Deterministic shelf packer.
 *
 * Boxes are sorted tallest-first (ties broken by width, then by input index, so
 * the order is a total one and equal boxes never swap), then laid down in rows:
 * each row is as tall as its first box, and a box that does not fit the current
 * row starts a new one. Shelf packing is not optimal, but it is O(n log n),
 * trivially reproducible, and wastes little on sprite sheets, where sprites
 * tend to cluster around a few heights.
 *
 * Several candidate widths are tried — every power of two that can hold the
 * widest box, up to `MAX_ATLAS_SIDE` — and the smallest-area layout that fits
 * inside the cap on BOTH axes wins, preferring the squarer layout on a tie.
 * Both dimensions are rounded up to a power of two because some GPUs still want
 * it and no engine minds it.
 *
 * When nothing fits, this throws `AtlasTooLargeError` naming the smallest atlas
 * the selection would need. Dropping a sprite instead would hand back an
 * archive missing pixels the manifest promises, which is worse than an error a
 * user can act on.
 *
 * `gutter` is the transparent margin left after each box; it is not included in
 * the returned rectangles and does not pad the atlas edges. `labels` is
 * index-aligned with `boxes` and used only to name a box in an error.
 */
export function packAtlas(
  boxes: ManifestSize[],
  gutter = ATLAS_GUTTER,
  labels: readonly string[] = [],
): AtlasLayout {
  if (boxes.length === 0) return { width: 1, height: 1, placements: [] };

  const order = boxes
    .map((box, index) => ({ index, width: Math.max(1, Math.round(box.width)), height: Math.max(1, Math.round(box.height)) }))
    .sort((a, b) => b.height - a.height || b.width - a.width || a.index - b.index);

  // A single box past the cap can never be placed, whatever the rest of the
  // selection does — so it is named, in input order, before anything is packed.
  for (const box of [...order].sort((a, b) => a.index - b.index)) {
    if (box.width <= MAX_ATLAS_SIDE && box.height <= MAX_ATLAS_SIDE) continue;
    const name = labels[box.index] ?? `sprite ${box.index + 1}`;
    throw new AtlasTooLargeError(
      `"${name}" is ${box.width}x${box.height} px at this export scale, larger than the ` +
        `${MAX_ATLAS_SIDE} px atlas limit on its own. Reduce the export scale, or deselect it.`,
      { limit: MAX_ATLAS_SIDE, required: { width: box.width, height: box.height } },
    );
  }

  const widest = order.reduce((max, box) => Math.max(max, box.width), 1);
  let best: AtlasLayout | null = null;
  let smallestOverflow: AtlasLayout | null = null;

  for (let candidate = nextPowerOfTwo(widest); candidate <= MAX_ATLAS_SIDE; candidate *= 2) {
    const layout = shelfPack(order, candidate, gutter);
    // Width cannot exceed the candidate (every box fits it, and it is a power
    // of two), so only the shelves' total height can overflow.
    if (layout.height <= MAX_ATLAS_SIDE) {
      if (!best || isBetterLayout(layout, best)) best = layout;
    } else if (!smallestOverflow || isBetterLayout(layout, smallestOverflow)) {
      smallestOverflow = layout;
    }
    // Once a candidate is wide enough to hold everything on one shelf, wider
    // candidates can only get worse.
    if (candidate >= totalWidth(order, gutter)) break;
  }

  if (best) return best;

  const needed = smallestOverflow ?? shelfPack(order, MAX_ATLAS_SIDE, gutter);
  throw new AtlasTooLargeError(
    `These ${boxes.length} sprites need an atlas of at least ${needed.width}x${needed.height} px at this ` +
      `export scale, past the ${MAX_ATLAS_SIDE}x${MAX_ATLAS_SIDE} px limit. Reduce the export scale, or ` +
      'select fewer sprites, and export again.',
    { limit: MAX_ATLAS_SIDE, required: { width: needed.width, height: needed.height } },
  );
}

interface OrderedBox {
  index: number;
  width: number;
  height: number;
}

function shelfPack(order: OrderedBox[], maxWidth: number, gutter: number): AtlasLayout {
  const placements: AtlasPlacement[] = new Array<AtlasPlacement>(order.length);
  let shelfY = 0;
  let shelfHeight = 0;
  let cursorX = 0;
  let extentX = 0;
  let extentY = 0;

  for (const box of order) {
    if (cursorX > 0 && cursorX + box.width > maxWidth) {
      shelfY += shelfHeight + gutter;
      shelfHeight = 0;
      cursorX = 0;
    }
    placements[box.index] = { x: cursorX, y: shelfY, width: box.width, height: box.height };
    extentX = Math.max(extentX, cursorX + box.width);
    extentY = Math.max(extentY, shelfY + box.height);
    cursorX += box.width + gutter;
    shelfHeight = Math.max(shelfHeight, box.height);
  }

  return {
    width: nextPowerOfTwo(extentX),
    height: nextPowerOfTwo(extentY),
    placements,
  };
}

function isBetterLayout(candidate: AtlasLayout, incumbent: AtlasLayout): boolean {
  const candidateArea = candidate.width * candidate.height;
  const incumbentArea = incumbent.width * incumbent.height;
  if (candidateArea !== incumbentArea) return candidateArea < incumbentArea;
  const candidateSkew = Math.abs(candidate.width - candidate.height);
  const incumbentSkew = Math.abs(incumbent.width - incumbent.height);
  if (candidateSkew !== incumbentSkew) return candidateSkew < incumbentSkew;
  return candidate.width < incumbent.width;
}

function totalWidth(order: OrderedBox[], gutter: number): number {
  return order.reduce((sum, box) => sum + box.width + gutter, 0);
}

function nextPowerOfTwo(value: number): number {
  let power = 1;
  while (power < value) power *= 2;
  return power;
}

// ── Pixels ────────────────────────────────────────────────────────────────

/**
 * Coerce whatever the sprite is carrying into a readable RGBA view.
 *
 * Order matters: an `ImageData`-shaped object is used directly (no canvas, so
 * node tests and the worker's own buffers work), then `OffscreenCanvas`, then a
 * DOM canvas. Anywhere none of those exist the answer is `null`, which means
 * "untrimmed" rather than an error — a manifest without trim data is still a
 * valid, loadable manifest.
 */
export async function readPixelView(source: unknown): Promise<PixelView | null> {
  if (source === null || source === undefined) return null;
  if (isPixelView(source)) return source;

  const blob = typeof Blob !== 'undefined' && source instanceof Blob ? source : null;
  const drawable = blob
    ? typeof createImageBitmap === 'function'
      ? await createImageBitmap(blob)
      : null
    : (source as CanvasImageSource);
  if (!drawable) return null;

  const dimensions = drawableSize(drawable);
  if (!dimensions) return null;

  const context = createContext(dimensions.width, dimensions.height);
  if (!context) return null;

  try {
    context.drawImage(drawable, 0, 0, dimensions.width, dimensions.height);
    return context.getImageData(0, 0, dimensions.width, dimensions.height);
  } catch {
    // Not a drawable source, or a tainted canvas. Untrimmed is the safe answer.
    return null;
  }
}

function isPixelView(value: unknown): value is PixelView {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { width?: unknown; height?: unknown; data?: unknown };
  if (typeof candidate.width !== 'number' || typeof candidate.height !== 'number') return false;
  const data = candidate.data;
  return data instanceof Uint8ClampedArray || data instanceof Uint8Array;
}

function drawableSize(source: CanvasImageSource): ManifestSize | null {
  const candidate = source as { width?: unknown; height?: unknown };
  if (typeof candidate.width === 'number' && typeof candidate.height === 'number') {
    if (candidate.width > 0 && candidate.height > 0) {
      return { width: candidate.width, height: candidate.height };
    }
  }
  return null;
}

function createContext(width: number, height: number): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    return canvas.getContext('2d', { willReadFrequently: true });
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas.getContext('2d', { willReadFrequently: true });
  }
  return null;
}

// ── Naming ────────────────────────────────────────────────────────────────

/**
 * The frame name a sprite gets before de-duplication. An unnamed sprite still
 * needs a key an importer can address it by. Exported because `exportArchive`
 * uses it to confirm a frame really belongs to the sprite it is about to write.
 */
export function baseFrameName(name: string): string {
  return name.trim() === '' ? 'sprite' : name;
}

/**
 * Reduce a sprite name to characters that survive every archive tool and file
 * system, matching the `archivePath` pattern the schema enforces.
 */
export function sanitiseFileBase(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned === '' ? 'sprite' : cleaned;
}

/**
 * Make `value` unique within `taken` by appending `_2`, `_3`, … before the
 * extension. Deterministic: the same input order always produces the same
 * suffixes.
 */
function uniqueValue(value: string, taken: Set<string>): string {
  if (!taken.has(value)) {
    taken.add(value);
    return value;
  }
  const dot = value.lastIndexOf('.');
  const stem = dot > 0 ? value.slice(0, dot) : value;
  const extension = dot > 0 ? value.slice(dot) : '';
  for (let index = 2; ; index++) {
    const candidate = `${stem}_${index}${extension}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

// ── Small shared helpers ──────────────────────────────────────────────────

/**
 * Exported pixel size for a nearest-neighbour scale. Shared with the exporter
 * so the manifest's geometry can never disagree with the PNG it describes.
 */
export function scaledSize(width: number, height: number, scale: number): ManifestSize {
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** The alternative whose pixels this frame exports. */
export function activeAlternative(sprite: SpriteData): SpriteAlternative | undefined {
  return (
    sprite.alternatives.find((alt) => alt.id === sprite.activeAlternativeId) ??
    sprite.alternatives.find((alt) => alt.id === sprite.baselineId) ??
    sprite.alternatives[0]
  );
}

/**
 * Accept either entry shape. `SpriteData` has no `sprite` property and
 * `ManifestSpriteInput` requires one, so the discrimination is total.
 */
function toSpriteInput(entry: ManifestSpriteEntry): ManifestSpriteInput {
  return 'sprite' in entry ? entry : { sprite: entry };
}

/**
 * Copy provenance from the alternative actually being exported. Only the active
 * alternative's provenance is carried: recording another candidate's model and
 * prompt against pixels it did not produce would be a false record.
 */
function copyProvenance(provenance: GenerationProvenance | undefined): GenerationProvenance | undefined {
  if (!provenance) return undefined;
  const copy: GenerationProvenance = {
    model: provenance.model,
    prompt: provenance.prompt,
    sourceHash: provenance.sourceHash,
    createdAt: Math.round(provenance.createdAt),
  };
  if (provenance.generationId !== undefined) copy.generationId = provenance.generationId;
  return copy;
}

function normaliseRect(rect: Rect): Rect {
  return {
    x: Math.max(0, Math.round(rect.x)),
    y: Math.max(0, Math.round(rect.y)),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
}

/** Rebuilt field by field so key order — and therefore the JSON bytes — is fixed. */
function normaliseOptions(options: ProcessingOptions): ProcessingOptions {
  return {
    backgroundTolerance: round(options.backgroundTolerance),
    minSpriteSize: round(options.minSpriteSize),
    padding: round(options.padding),
    mergeGap: round(options.mergeGap),
    exportScale: options.exportScale === 'auto' ? 'auto' : round(options.exportScale),
    edgeTrim: Math.round(options.edgeTrim),
    innerStroke: round(options.innerStroke),
    removeEnclosedBackground: options.removeEnclosedBackground,
    squareCropMode: options.squareCropMode,
  };
}

function round(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** PRECISION;
  return Math.round(value * factor) / factor;
}

function clamp01(value: number): number {
  return clampRange(value, 0, 1);
}

function clampRange(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

/**
 * Canonical serialisation used by the exporter and the determinism test:
 * two-space indent, trailing newline, key order fixed by `buildManifest`.
 */
export function serialiseManifest(manifest: AtlasManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
