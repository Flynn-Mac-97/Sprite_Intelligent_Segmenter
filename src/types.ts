export interface SpriteRegion {
  /** Top-left X in the source image */
  x: number;
  /** Top-left Y in the source image */
  y: number;
  width: number;
  height: number;
  /** Number of opaque pixels (area of actual content) */
  pixelCount: number;
}

export interface SpriteData {
  id: string;
  name: string;
  region: SpriteRegion;
  /** Canvas containing the cropped, transparent-background sprite */
  canvas: HTMLCanvasElement;
  /** Whether this sprite is included in the next export */
  selected: boolean;
}

export interface ProcessingOptions {
  /** 0–120 RGB euclidean tolerance for background flood fill */
  backgroundTolerance: number;
  /** Minimum pixel area to consider a component a valid sprite */
  minSpriteSize: number;
  /** Extra pixels to add around each sprite bounding box */
  padding: number;
  /** Merge components whose bounding boxes are within this many pixels */
  mergeGap: number;
  /** Scale factor for exported PNGs (nearest-neighbour) */
  exportScale: number;
  /** Number of erosion passes to strip background fringe from alpha edges (0–4) */
  edgeTrim: number;
}

export type ProcessingStep =
  | 'idle'
  | 'loading'
  | 'removing-bg'
  | 'slicing'
  | 'done'
  | 'error';
