/**
 * Manifest construction (TARGET.md outcome 1).
 *
 * Turns the editor's sprites into the engine-neutral document described by
 * `schema/sprite-manifest.schema.json`. Framework-free and DOM-optional: the
 * only browser API touched is a feature-detected 2D canvas used to read alpha,
 * and callers that already hold pixels can skip even that by passing `pixels`.
 *
 * Determinism (required by outcome 1's "load unedited" bar):
 *   - frames appear in the order the caller supplied them, and nothing here
 *     iterates an object, Map or Set whose order could vary;
 *   - no clock is read — the only timestamp in the document is the one
 *     `GenerationProvenance.createdAt` already carried;
 *   - every number written is rounded to a fixed precision.
 * Building the same input twice therefore yields byte-identical JSON.
 */

import {
  MANIFEST_VERSION,
  type GenerationProvenance,
  type ManifestFrame,
  type ProcessingOptions,
  type Rect,
  type SpriteAlternative,
  type SpriteData,
  type SpriteManifest,
  type TrimBox,
} from '../contracts';

/** Directory every sprite PNG lives in inside the export archive. */
export const ARCHIVE_SPRITE_DIR = 'sprites';

/** Default `generator` block. Override per build if you vendor this tool. */
export const MANIFEST_GENERATOR: SpriteManifest['generator'] = {
  name: 'sprite-intelligent-segmenter',
  version: '0.1.0',
};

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
  /**
   * Nearest-neighbour factor applied at export time (see
   * `resolveExportScale`). Defaults to 1.
   */
  scale?: number;
  /**
   * Exported pixel size. Defaults to the active alternative's dimensions with
   * `scale` applied, using the same rounding as the exporter's scaler.
   */
  size?: { width: number; height: number };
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
  /** Overrides the computed pivot. Normalised frame space, origin top-left. */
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
  source: SpriteManifest['source'];
  options: ProcessingOptions;
  generator?: SpriteManifest['generator'];
  /**
   * Export scale for entries that do not carry their own. `'auto'` cannot be
   * resolved here — detection needs the pixels and lives in the scaler — so it
   * is recorded as 1; resolve it first with `resolveExportPlan` from
   * `../export/zip` if you want per-sprite detection.
   */
  scale?: number | 'auto';
  /**
   * Alpha strictly greater than this counts as content when computing
   * `trimmed`. 0 (any non-transparent pixel) by default.
   */
  alphaThreshold?: number;
}

/** Decimal places every derived number is rounded to before serialisation. */
const PRECISION = 6;

/**
 * Build a manifest. Async because reading pixels off an `ImageBitmap` or `Blob`
 * may require `createImageBitmap`; nothing else here awaits.
 */
export async function buildManifest(input: BuildManifestInput): Promise<SpriteManifest> {
  const threshold = input.alphaThreshold ?? 0;
  const takenFiles = new Set<string>();
  const takenNames = new Set<string>();
  const frames: ManifestFrame[] = [];

  for (const entry of input.sprites) {
    frames.push(await buildFrame(toSpriteInput(entry), input, threshold, takenFiles, takenNames));
  }

  return {
    schema: 'sprite-segmenter/manifest',
    version: MANIFEST_VERSION,
    generator: input.generator ?? MANIFEST_GENERATOR,
    source: {
      name: input.source.name,
      width: Math.round(input.source.width),
      height: Math.round(input.source.height),
      hash: input.source.hash,
    },
    options: normaliseOptions(input.options),
    frames,
  };
}

async function buildFrame(
  entry: ManifestSpriteInput,
  input: BuildManifestInput,
  threshold: number,
  takenFiles: Set<string>,
  takenNames: Set<string>,
): Promise<ManifestFrame> {
  const { sprite } = entry;
  const active = activeAlternative(sprite);
  const frame = normaliseRect(sprite.region);

  const scale = entry.scale ?? (typeof input.scale === 'number' ? input.scale : 1);
  const size = entry.size ?? scaledSize(active?.width ?? frame.width, active?.height ?? frame.height, scale);

  const pixels = entry.pixels ?? (await readPixelView(active?.bitmap));
  const trimmed = computeTrim(frame, pixels, threshold);

  const name = uniqueValue(baseFrameName(sprite.name), takenNames);
  const file = entry.file ?? uniqueValue(`${ARCHIVE_SPRITE_DIR}/${sanitiseFileBase(name)}.png`, takenFiles);
  takenFiles.add(file);

  const pivot = entry.pivot ?? defaultPivot(frame, trimmed);

  const manifestFrame: ManifestFrame = {
    name,
    file,
    frame,
    trimmed,
    pivot: { x: clamp01(round(pivot.x)), y: clamp01(round(pivot.y)) },
    size: { width: Math.max(1, Math.round(size.width)), height: Math.max(1, Math.round(size.height)) },
    scale: round(scale),
    sourceHash: entry.sourceHash ?? input.source.hash,
    origin: sprite.region.origin,
  };

  const provenance = copyProvenance(active?.provenance);
  if (provenance) manifestFrame.provenance = provenance;

  return manifestFrame;
}

// ── Trim and pivot ────────────────────────────────────────────────────────

/**
 * Tight opaque bounds inside `frame`, expressed in source-image space.
 *
 * The alternative's pixel grid need not match the frame (a generated
 * alternative is often larger), so bounds are measured in the grid the pixels
 * actually live in and then mapped back into frame space proportionally —
 * outwards, so the trim box never clips content it should contain.
 *
 * Falls back to the whole frame when there is nothing to measure (no pixels
 * available), when no pixel is transparent, and when every pixel is
 * transparent. An untrimmed frame is always the safe answer: `trimmed` equals
 * `frame`, and an importer that ignores trimming sees no change.
 */
export function computeTrim(frame: Rect, pixels: PixelView | null | undefined, alphaThreshold = 0): TrimBox {
  if (!pixels || pixels.width <= 0 || pixels.height <= 0) return { ...frame };

  const { width, height, data } = pixels;
  if (data.length < width * height * 4) return { ...frame };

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

  // Fully transparent: nothing to tighten around.
  if (maxX < 0 || maxY < 0) return { ...frame };
  // Fully opaque: the frame is already tight.
  if (minX === 0 && minY === 0 && maxX === width - 1 && maxY === height - 1) return { ...frame };

  const scaleX = frame.width / width;
  const scaleY = frame.height / height;

  const left = frame.x + Math.floor(minX * scaleX);
  const top = frame.y + Math.floor(minY * scaleY);
  const right = frame.x + Math.ceil((maxX + 1) * scaleX);
  const bottom = frame.y + Math.ceil((maxY + 1) * scaleY);

  const x = clampRange(left, frame.x, frame.x + frame.width - 1);
  const y = clampRange(top, frame.y, frame.y + frame.height - 1);
  const trimWidth = clampRange(right - x, 1, frame.x + frame.width - x);
  const trimHeight = clampRange(bottom - y, 1, frame.y + frame.height - y);

  return { x, y, width: trimWidth, height: trimHeight };
}

/**
 * Default pivot convention: the bottom-centre of the TRIMMED box, expressed
 * normalised in FRAME space with the origin at the frame's top-left.
 *
 *   pivot.x = (trimmed.x + trimmed.width / 2 - frame.x) / frame.width
 *   pivot.y = (trimmed.y + trimmed.height     - frame.y) / frame.height
 *
 * Bottom-centre because it is the anchor a 2D engine wants by default: it keeps
 * a character's feet on the ground and a prop's base on its tile no matter how
 * much empty space the detector left above the content. Measuring it on the
 * trimmed box (not the frame) means padding changes do not move the anchor,
 * while expressing it in frame space means the value stays meaningful for an
 * importer that ignores `trimmed` entirely: multiply by `size` and you get the
 * pivot in exported pixels.
 *
 * y = 1 and x = 0.5 exactly when the content reaches the frame's bottom edge
 * and is horizontally centred in it.
 */
export function defaultPivot(frame: Rect, trimmed: Rect): { x: number; y: number } {
  if (frame.width <= 0 || frame.height <= 0) return { x: 0.5, y: 1 };
  return {
    x: (trimmed.x + trimmed.width / 2 - frame.x) / frame.width,
    y: (trimmed.y + trimmed.height - frame.y) / frame.height,
  };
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

function drawableSize(source: CanvasImageSource): { width: number; height: number } | null {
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
 * system, matching the `file` pattern the schema enforces.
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
 * so the manifest's `size` can never disagree with the PNG it describes.
 */
export function scaledSize(width: number, height: number, scale: number): { width: number; height: number } {
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Accept either entry shape. `SpriteData` has no `sprite` property and
 * `ManifestSpriteInput` requires one, so the discrimination is total.
 */
function toSpriteInput(entry: ManifestSpriteEntry): ManifestSpriteInput {
  return 'sprite' in entry ? entry : { sprite: entry };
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
export function serialiseManifest(manifest: SpriteManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
