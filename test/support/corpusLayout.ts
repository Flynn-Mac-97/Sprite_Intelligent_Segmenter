/**
 * What each corpus sheet *contains*, derived from the generator that draws it
 * (`tools/make-fixtures.mjs`) — never from what the pipeline currently returns.
 *
 * This is the whole point of the corpus: an expectation copied out of today's
 * output can only ever confirm that the code still does what it did. Every
 * number below is read off the shape list in the generator, so when detection
 * and this table disagree, the disagreement is the finding.
 *
 * TARGET.md P0 outcome 1: "Corpus ≥10 sheets (grid, ragged, AI-gen, pre-cut,
 * fringed) end to end".
 */
import type { Rect } from '../../src/core/contracts';

export interface CorpusSheet {
  file: string;
  /** Regions detection must return at the app's default options. */
  sprites: number;
  /**
   * Distinct sprites the sheet actually draws, when the defaults cannot
   * separate them and an in-app correction has to. Absent when it equals
   * `sprites`.
   */
  authored?: number;
  /** Where that number comes from, in the generator's own terms. */
  derivation: string;
  /** Shape bounding boxes, where the layout is worth checking individually. */
  shapes?: Rect[];
}

// ── large-1024: 64 seeded shapes ──────────────────────────────────────────
//
// The only sheet whose count cannot be read off the source by eye. The
// generator uses a seeded LCG, so the 64 boxes are reproducible exactly; the
// grouping below then applies the *published* merge rule — "regions closer than
// `mergeGap` are treated as one sprite" (`OptionsPanel`, "Merge gap") — to those
// boxes. It models the sheet, not the pipeline: no pixel is read here.

const LARGE_SIDE = 1024;

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function clipToSheet(x: number, y: number, width: number, height: number): Rect {
  const x1 = Math.max(0, x);
  const y1 = Math.max(0, y);
  const x2 = Math.min(LARGE_SIDE - 1, x + width - 1);
  const y2 = Math.min(LARGE_SIDE - 1, y + height - 1);
  return { x: x1, y: y1, width: x2 - x1 + 1, height: y2 - y1 + 1 };
}

/** The 64 shapes `large-1024.png` paints, in order. */
function largeSheetShapes(): Rect[] {
  const random = lcg(4242);
  const shapes: Rect[] = [];
  for (let index = 0; index < 64; index++) {
    const x = Math.floor(random() * 960) + 16;
    const y = Math.floor(random() * 960) + 16;
    const size = 24 + Math.floor(random() * 48);
    if (index % 2 === 0) {
      shapes.push(clipToSheet(x, y, size, size));
    } else {
      const radius = Math.floor(size / 2);
      shapes.push(clipToSheet(x - radius, y - radius, radius * 2 + 1, radius * 2 + 1));
    }
  }
  return shapes;
}

/**
 * Cluster id per shape: two shapes share one when they touch, overlap, or sit
 * within `gap` of each other, transitively through shapes — never through empty
 * space. This is the published rule read literally ("regions closer than this
 * are treated as one sprite") and it is deliberately *not* how the pipeline
 * merges today; see the large-sheet test in `test/corpus.test.ts`.
 */
export function clusterIndices(shapes: readonly Rect[], gap: number): number[] {
  const parent = shapes.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root] ?? root;
    return root;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  for (let a = 0; a < shapes.length; a++) {
    for (let b = a + 1; b < shapes.length; b++) {
      const one = shapes[a];
      const two = shapes[b];
      if (!one || !two) continue;
      const apart =
        one.x - gap > two.x + two.width ||
        two.x - gap > one.x + one.width ||
        one.y - gap > two.y + two.height ||
        two.y - gap > one.y + one.height;
      if (!apart) union(a, b);
    }
  }

  return shapes.map((_, index) => find(index));
}

const LARGE_SHAPES = largeSheetShapes();

/**
 * Clustering the *seeded shapes* gives 46; clustering the *components* the
 * labeller finds gives 45, which is what detection must return.
 *
 * The difference is one pair, and it is not a defect. Five of the seeded shapes
 * overlap into a single L-shaped component whose bounding box is 88×139@509,723;
 * a sixth shape, 43×43@590,685, sits in the L's concave corner. The two
 * component boxes genuinely intersect — 7 px across x, 5 px across y — so any
 * bounding-box merge must fuse them, `mergeGap` or no `mergeGap`. At shape level
 * that 43×43 is ≥ 10 px from each of the five individually, which is why the
 * shape-level count is one higher. Keeping them apart would need silhouette
 * proximity rather than box proximity, and would then emit two source frames
 * that overlap on the sheet.
 */
const LARGE_SHAPE_CLUSTERS = new Set(clusterIndices(LARGE_SHAPES, 4)).size;

export const CORPUS: readonly CorpusSheet[] = [
  {
    file: 'grid-uniform.png',
    sprites: 12,
    derivation: '3 rows × 4 columns of 32 px frames on a 64 px pitch',
  },
  {
    file: 'ragged-mixed.png',
    sprites: 6,
    derivation: '2 discs and 4 rectangles, none within the 4 px merge gap',
  },
  {
    // This sheet exists to sit exactly on the merge boundary, and the boundary
    // is inclusive (`contracts.ts`): a 4 px gap merges at `mergeGap` 4.
    file: 'close-neighbours.png',
    sprites: 2,
    authored: 3,
    derivation:
      'two 40×48 blocks exactly 4 px apart — fused at the inclusive default gap — plus one 24×36 block',
  },
  {
    file: 'enclosed-background.png',
    sprites: 2,
    derivation: 'two rings; the background visible through each hole is not a sprite',
  },
  {
    file: 'fringed-white.png',
    sprites: 2,
    derivation: 'one disc and one rectangle; the 1 px halo dots are below the 64 px² minimum',
  },
  {
    file: 'pre-cut-alpha.png',
    sprites: 2,
    derivation: 'one disc and one rectangle on an already-transparent sheet',
  },
  {
    file: 'dense-48.png',
    sprites: 48,
    derivation: '6 rows × 8 columns of 24×26 frames',
  },
  {
    file: 'edge-touching.png',
    sprites: 3,
    derivation: 'two 40×40 blocks in opposite corners and one disc between them',
    shapes: [
      { x: 0, y: 0, width: 40, height: 40 },
      { x: 60, y: 40, width: 41, height: 41 },
      { x: 120, y: 80, width: 40, height: 40 },
    ],
  },
  {
    file: 'thin-strokes.png',
    sprites: 1,
    derivation: 'five 2 px verticals joined along their tops by one 122 px bar — a single comb',
  },
  {
    file: 'single-sprite.png',
    sprites: 1,
    derivation: 'one disc; the two dark eyes are inside its silhouette',
  },
  {
    file: 'large-1024.png',
    // Derived at run time by the merge-contract test, which clusters the
    // components the labeller finds; this literal is the cross-check.
    sprites: 45,
    derivation:
      `64 seeded shapes overlapping into 51 components, which cluster into 45 at the 4 px gap ` +
      `(clustering the shapes themselves gives ${LARGE_SHAPE_CLUSTERS} — see LARGE_SHAPE_CLUSTERS for the one pair that differs and why)`,
    shapes: LARGE_SHAPES,
  },
];
