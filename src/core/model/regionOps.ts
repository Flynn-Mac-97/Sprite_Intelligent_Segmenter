/**
 * Pure region geometry for the editing tools (TARGET.md outcome 1: "any
 * mis-detection is fixable in-app").
 *
 * No DOM, no pixels, no state. Everything here is a total function of its
 * arguments so it can run on the worker side, inside a command, or in a test.
 *
 * Geometry edits change which source pixels a sprite owns, but this module
 * never touches pixels. Instead the `plan*` helpers return the new geometry
 * **plus** a `CropRequest` describing the pixels the caller must produce. The
 * UI fulfils the request (it owns the source bitmap and a canvas) and hands the
 * resulting crop to a command, which stays pure and reversible.
 *
 * Coordinates are source-image pixels and are always snapped to integers.
 */

import type { Rect, SpriteRegion } from '../contracts';

// ── Types ─────────────────────────────────────────────────────────────────

export interface Point {
  x: number;
  y: number;
}

/** Orientation of the cut line, not of the resulting pair. */
export type SplitAxis = 'horizontal' | 'vertical';

/** The eight resize grips, named by compass direction. */
export type ResizeHandle = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';

export const RESIZE_HANDLES: readonly ResizeHandle[] = [
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
  'nw',
];

/**
 * Pixels a geometry edit invalidates. The caller redraws `rect` from the source
 * image and passes the result to the matching command as a `CropImage`.
 */
export interface CropRequest {
  /** Region (and sprite) the new pixels belong to. */
  regionId: string;
  /** Area of the source image to re-crop. */
  rect: Rect;
}

export interface RegionPlan {
  region: SpriteRegion;
  request: CropRequest;
}

export interface SplitPlan {
  axis: SplitAxis;
  /** Source-space coordinate of the cut. */
  at: number;
  parts: [SpriteRegion, SpriteRegion];
  requests: [CropRequest, CropRequest];
}

export interface MergePlan {
  region: SpriteRegion;
  request: CropRequest;
  /** Ids consumed by the merge, in the order supplied. */
  sourceIds: string[];
}

// ── Ids ───────────────────────────────────────────────────────────────────

let regionCounter = 0;
const idSeed = (Date.now() % 0xffffff).toString(36);

/** Monotonic id for a hand-authored region. Never collides with a detected id. */
export function nextRegionId(): string {
  regionCounter += 1;
  return `rgn-${idSeed}-${regionCounter.toString(36)}`;
}

// ── Rect maths ────────────────────────────────────────────────────────────

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return value < min ? min : value > max ? max : value;
}

function roundRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

export function rectsEqual(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function containsPoint(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x < rect.x + rect.width &&
    point.y < rect.y + rect.height
  );
}

/**
 * Snap `rect` to integers and force it inside `bounds`, preserving size where
 * possible and shrinking only when the rect is larger than the bounds. The
 * result always satisfies `x >= bounds.x`, `x + width <= bounds.x + bounds.width`
 * (and the same vertically).
 */
export function clampRect(rect: Rect, bounds: Rect): Rect {
  const b = roundRect(bounds);
  const r = roundRect(rect);
  const maxWidth = Math.max(0, b.width);
  const maxHeight = Math.max(0, b.height);
  const width = Math.min(Math.max(r.width, 1), maxWidth);
  const height = Math.min(Math.max(r.height, 1), maxHeight);
  return {
    x: clampNumber(r.x, b.x, b.x + maxWidth - width),
    y: clampNumber(r.y, b.y, b.y + maxHeight - height),
    width,
    height,
  };
}

/** Smallest rect covering every input. Returns a zero rect for an empty list. */
export function mergeRects(rects: readonly Rect[]): Rect {
  const first = rects[0];
  if (!first) return { x: 0, y: 0, width: 0, height: 0 };
  let left = first.x;
  let top = first.y;
  let right = first.x + first.width;
  let bottom = first.y + first.height;
  for (let i = 1; i < rects.length; i += 1) {
    const rect = rects[i];
    if (!rect) continue;
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Cut `rect` in two.
 *
 * - `'vertical'` — a vertical cut line at `x === at`, giving [left, right].
 * - `'horizontal'` — a horizontal cut line at `y === at`, giving [top, bottom].
 *
 * `at` is clamped so both halves keep at least one pixel; the two halves always
 * tile the original exactly, so `mergeRects(splitRect(r, ...)) === r`.
 */
export function splitRect(rect: Rect, axis: SplitAxis, at: number): [Rect, Rect] {
  const r = roundRect(rect);
  if (axis === 'vertical') {
    const cut = clampNumber(Math.round(at), r.x + 1, r.x + Math.max(1, r.width) - 1);
    return [
      { x: r.x, y: r.y, width: cut - r.x, height: r.height },
      { x: cut, y: r.y, width: r.x + r.width - cut, height: r.height },
    ];
  }
  const cut = clampNumber(Math.round(at), r.y + 1, r.y + Math.max(1, r.height) - 1);
  return [
    { x: r.x, y: r.y, width: r.width, height: cut - r.y },
    { x: r.x, y: cut, width: r.width, height: r.y + r.height - cut },
  ];
}

/**
 * Drag one of the eight handles by (dx, dy).
 *
 * The dragged edges move; the opposite edges stay put. The result never leaves
 * `bounds` and never drops below `minSize` on either axis (unless `bounds` is
 * itself smaller than `minSize`, in which case it fills the bounds).
 */
export function resizeByHandle(
  rect: Rect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  bounds: Rect,
  minSize = 1,
): Rect {
  const b = roundRect(bounds);
  const r = roundRect(rect);
  const minWidth = Math.min(Math.max(1, Math.round(minSize)), Math.max(1, b.width));
  const minHeight = Math.min(Math.max(1, Math.round(minSize)), Math.max(1, b.height));
  const boundsLeft = b.x;
  const boundsTop = b.y;
  const boundsRight = b.x + b.width;
  const boundsBottom = b.y + b.height;

  const movesWest = handle.includes('w');
  const movesEast = handle.includes('e');
  const movesNorth = handle.includes('n');
  const movesSouth = handle.includes('s');

  let left = r.x + (movesWest ? Math.round(dx) : 0);
  let right = r.x + r.width + (movesEast ? Math.round(dx) : 0);
  let top = r.y + (movesNorth ? Math.round(dy) : 0);
  let bottom = r.y + r.height + (movesSouth ? Math.round(dy) : 0);

  // Keep every edge inside the bounds first, then repair size.
  left = clampNumber(left, boundsLeft, boundsRight);
  right = clampNumber(right, boundsLeft, boundsRight);
  top = clampNumber(top, boundsTop, boundsBottom);
  bottom = clampNumber(bottom, boundsTop, boundsBottom);

  if (right - left < minWidth) {
    if (movesWest && !movesEast) {
      left = right - minWidth;
      if (left < boundsLeft) {
        left = boundsLeft;
        right = Math.min(boundsLeft + minWidth, boundsRight);
      }
    } else {
      right = left + minWidth;
      if (right > boundsRight) {
        right = boundsRight;
        left = Math.max(boundsRight - minWidth, boundsLeft);
      }
    }
  }

  if (bottom - top < minHeight) {
    if (movesNorth && !movesSouth) {
      top = bottom - minHeight;
      if (top < boundsTop) {
        top = boundsTop;
        bottom = Math.min(boundsTop + minHeight, boundsBottom);
      }
    } else {
      bottom = top + minHeight;
      if (bottom > boundsBottom) {
        bottom = boundsBottom;
        top = Math.max(boundsBottom - minHeight, boundsTop);
      }
    }
  }

  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Topmost region under `point`, or null. Later regions win, matching paint order. */
export function hitTest<T extends Rect>(regions: readonly T[], point: Point): T | null {
  for (let i = regions.length - 1; i >= 0; i -= 1) {
    const region = regions[i];
    if (region && containsPoint(region, point)) return region;
  }
  return null;
}

// ── Plans (geometry + the pixels the UI must supply) ──────────────────────

function cropRequest(regionId: string, rect: Rect): CropRequest {
  return { regionId, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
}

/** A hand-drawn region. `pixelCount` is 0 until the caller measures it. */
export function planAddRegion(rect: Rect, bounds: Rect, id: string = nextRegionId()): RegionPlan {
  const clamped = clampRect(rect, bounds);
  const region: SpriteRegion = { ...clamped, id, pixelCount: 0, origin: 'manual' };
  return { region, request: cropRequest(id, clamped) };
}

export function planResize(
  region: SpriteRegion,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  bounds: Rect,
  minSize = 1,
): RegionPlan {
  const rect = resizeByHandle(region, handle, dx, dy, bounds, minSize);
  return { region: { ...region, ...rect }, request: cropRequest(region.id, rect) };
}

export function planMove(region: SpriteRegion, dx: number, dy: number, bounds: Rect): RegionPlan {
  const rect = clampRect(
    { x: region.x + dx, y: region.y + dy, width: region.width, height: region.height },
    bounds,
  );
  return { region: { ...region, ...rect }, request: cropRequest(region.id, rect) };
}

/** Two halves, both marked `origin: 'split'`, each with its own crop request. */
export function planSplit(
  region: SpriteRegion,
  axis: SplitAxis,
  at: number,
  ids: readonly [string, string],
): SplitPlan {
  const [firstRect, secondRect] = splitRect(region, axis, at);
  const [firstId, secondId] = ids;
  const parts: [SpriteRegion, SpriteRegion] = [
    { ...firstRect, id: firstId, pixelCount: 0, origin: 'split' },
    { ...secondRect, id: secondId, pixelCount: 0, origin: 'split' },
  ];
  const cut =
    axis === 'vertical' ? firstRect.x + firstRect.width : firstRect.y + firstRect.height;
  return {
    axis,
    at: cut,
    parts,
    requests: [cropRequest(firstId, firstRect), cropRequest(secondId, secondRect)],
  };
}

/** Bounding region over `regions`, marked `origin: 'merged'`. */
export function planMerge(regions: readonly SpriteRegion[], id: string = nextRegionId()): MergePlan {
  const rect = mergeRects(regions);
  let pixelCount = 0;
  for (const region of regions) pixelCount += region.pixelCount;
  return {
    region: { ...rect, id, pixelCount, origin: 'merged' },
    request: cropRequest(id, rect),
    sourceIds: regions.map((region) => region.id),
  };
}
