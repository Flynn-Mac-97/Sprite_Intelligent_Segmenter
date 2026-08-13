/**
 * Shared contracts for the React build. Framework-free on purpose: everything in
 * `src/core` must run inside a Web Worker as well as on the main thread.
 *
 * These types are the interface boundary between the four workstreams
 * (pipeline, model/commands, manifest/export, UI). Change them deliberately.
 */

// ── Geometry ──────────────────────────────────────────────────────────────

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A detected or hand-authored sprite region in source-image space. */
export interface SpriteRegion extends Rect {
  id: string;
  /** Opaque pixel count inside the region; 0 when the region was hand-drawn. */
  pixelCount: number;
  /** How this region came to exist — surfaced in the manifest as provenance. */
  origin: 'detected' | 'manual' | 'split' | 'merged';
}

/** Tight content bounds inside a region, used for trim + pivot in the manifest. */
export interface TrimBox extends Rect {}

// ── Sprites and alternatives ──────────────────────────────────────────────

export type AlternativeKind = 'original' | 'generated' | 'imported';

export interface GenerationProvenance {
  model: string;
  prompt: string;
  /** SHA-256 of the source PNG bytes the generation was seeded from. */
  sourceHash: string;
  createdAt: number;
  /** Opaque id from the metered service; lets a debit be traced end to end. */
  generationId?: string;
}

export interface SpriteAlternative {
  id: string;
  label: string;
  kind: AlternativeKind;
  /** Pixels. ImageBitmap on the worker side, HTMLCanvasElement on the UI side. */
  bitmap: ImageBitmapSource;
  width: number;
  height: number;
  createdAt: number;
  provenance?: GenerationProvenance;
}

export interface SpriteData {
  id: string;
  name: string;
  region: SpriteRegion;
  /** Original detected crop, never overwritten (AGENTS.md:113). */
  baselineId: string;
  alternatives: SpriteAlternative[];
  activeAlternativeId: string;
  selected: boolean;
}

// ── Processing options ────────────────────────────────────────────────────

export interface ProcessingOptions {
  /** 0–120 RGB euclidean tolerance for background flood fill. */
  backgroundTolerance: number;
  /** Minimum opaque-pixel area for a component to count as a sprite. */
  minSpriteSize: number;
  /** Extra pixels around each sprite bounding box. */
  padding: number;
  /**
   * Merge components whose bounding boxes are within this many pixels.
   *
   * The boundary is inclusive: a gap of exactly `mergeGap` merges. "Merge gap 4"
   * reads as "close gaps up to 4 px", which is what a user setting the value
   * expects, and it is the reading the corpus's own clustering uses. Adjacency
   * is evaluated between the two original boxes, never against a grown union,
   * so proximity cannot chain through empty space.
   */
  mergeGap: number;
  /** Export scale factor (nearest-neighbour), or automatic. */
  exportScale: number | 'auto';
  /** Erosion passes stripping background fringe from alpha edges (0–4). */
  edgeTrim: number;
  /** Inner black stroke strength on edge pixels, 0–100. */
  innerStroke: number;
  /** Remove background-coloured regions enclosed by sprite silhouettes. */
  removeEnclosedBackground: boolean;
  /** Skip background removal; crop each sprite square with background intact. */
  squareCropMode: boolean;
}

export const DEFAULT_OPTIONS: ProcessingOptions = {
  backgroundTolerance: 30,
  minSpriteSize: 64,
  padding: 2,
  mergeGap: 4,
  exportScale: 'auto',
  edgeTrim: 1,
  innerStroke: 0,
  removeEnclosedBackground: true,
  squareCropMode: false,
};

// ── Worker protocol ───────────────────────────────────────────────────────
//
// The UI never runs a pixel loop. It posts a job, streams progress, and can
// cancel. TARGET.md outcome 2: no main-thread task over 50 ms, progress at
// least every 500 ms, cancel effective within 200 ms.

export interface AnalyzeRequest {
  type: 'analyze';
  jobId: string;
  bitmap: ImageBitmap;
  options: ProcessingOptions;
}

export interface CancelRequest {
  type: 'cancel';
  jobId: string;
}

export type WorkerRequest = AnalyzeRequest | CancelRequest;

export type PipelineStage = 'sampling' | 'removing-bg' | 'slicing' | 'cropping';

export interface ProgressMessage {
  type: 'progress';
  jobId: string;
  stage: PipelineStage;
  /** 0–1 across the whole job, monotonically non-decreasing. */
  ratio: number;
}

export interface AnalyzeResult {
  type: 'result';
  jobId: string;
  regions: SpriteRegion[];
  /** Per-region cropped pixels, index-aligned with `regions`. */
  crops: ImageBitmap[];
  /** Post-removal full-image preview for the workspace canvas. */
  preview: ImageBitmap;
  /** Sampled background colour, for UI readouts. */
  background: { r: number; g: number; b: number };
  elapsedMs: number;
}

export interface CancelledMessage {
  type: 'cancelled';
  jobId: string;
}

export interface ErrorMessage {
  type: 'error';
  jobId: string;
  message: string;
}

export type WorkerResponse = ProgressMessage | AnalyzeResult | CancelledMessage | ErrorMessage;

// ── Commands (undo/redo) ──────────────────────────────────────────────────
//
// Every state change goes through a command so undo/redo restores identical
// pixels (TARGET.md outcome 2) and the manifest can record what happened.

export interface Command<S> {
  /** Stable kind for tests and telemetry-free debugging. */
  kind: string;
  /** Human label shown in the history affordance. */
  label: string;
  apply(state: S): S;
  invert(state: S): S;
}

// ── Manifest (outcome 1) ──────────────────────────────────────────────────

export const MANIFEST_VERSION = 1 as const;

export interface ManifestFrame {
  name: string;
  /** File name inside the export archive. */
  file: string;
  /** Region in source-image space. */
  frame: Rect;
  /** Tight content bounds inside `frame`; equals `frame` when untrimmed. */
  trimmed: TrimBox;
  /** Pivot in normalised frame space, origin top-left. */
  pivot: { x: number; y: number };
  /** Exported pixel size after scaling. */
  size: { width: number; height: number };
  scale: number;
  sourceHash: string;
  origin: SpriteRegion['origin'];
  provenance?: GenerationProvenance;
}

export interface SpriteManifest {
  schema: 'sprite-segmenter/manifest';
  version: typeof MANIFEST_VERSION;
  generator: { name: string; version: string };
  source: {
    name: string;
    width: number;
    height: number;
    /** SHA-256 of the imported source file bytes. */
    hash: string;
  };
  options: ProcessingOptions;
  frames: ManifestFrame[];
}
