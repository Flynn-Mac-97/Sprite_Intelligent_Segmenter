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
  /** Original detected crop kept as a non-destructive baseline */
  canvas: HTMLCanvasElement;
  alternatives: SpriteAlternative[];
  activeAlternativeId: string;
  /** Whether this sprite is included in the next export */
  selected: boolean;
}

export interface SpriteAlternative {
  id: string;
  label: string;
  kind: 'original' | 'generated' | 'imported';
  canvas: HTMLCanvasElement;
  createdAt: number;
}

export interface StyleReference {
  id: string;
  name: string;
  image: HTMLImageElement;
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
  exportScale: number | 'auto';
  /** Number of erosion passes to strip background fringe from alpha edges (0–4) */
  edgeTrim: number;
  /** Strength of inner black stroke applied to edge pixels to hide colour fringe (0–100) */
  innerStroke: number;
  /** Remove background-coloured regions enclosed inside sprite silhouettes */
  removeEnclosedBackground: boolean;
  /** When true, skip bg removal and crop each sprite as a square with original background intact */
  squareCropMode: boolean;
}

export type ProcessingStep =
  | 'idle'
  | 'loading'
  | 'removing-bg'
  | 'slicing'
  | 'done'
  | 'error';
