import {
  type PassContext,
  type PixelBuffer,
  type RgbColor,
  DEFAULT_SLICE_MS,
  bandIndices,
  bandRows,
  clonePixelBuffer,
  nowMs,
  runInBands,
  subContext,
  throwIfCancelled,
  yieldToHost,
} from '../imageOps';

/**
 * Colours further apart than this are treated as different surfaces when
 * picking the modal background. Comfortably above JPEG speckle on a flat
 * background, comfortably below the distance from a background to a sprite.
 */
const CLUSTER_RADIUS_SQ = 32 * 32;

/**
 * Samples the background colour from the border of an image.
 *
 * The legacy version medianed the four corner patches *per channel*, which is
 * only a colour when the samples are unimodal. On a sheet whose sprites reach
 * two opposite corners each channel's median came from a different corner, and
 * the result was a colour present nowhere on the sheet — rgb(126,92,76) for a
 * sheet whose background is rgb(26,28,34). Every flood-fill seed then failed
 * its own tolerance test and nothing was erased at all.
 *
 * So: gather the border, group the samples by colour, and median the largest
 * group. On a sheet whose border is one surface every sample lands in one
 * group and the result is identical to the legacy median, which is why the
 * tuned behaviour on ordinary sheets is unchanged. When the border holds more
 * than one surface, the modal one wins instead of the average of all of them.
 */
export function sampleBackgroundColor(image: PixelBuffer): RgbColor {
  const { data, width, height } = image;
  if (width <= 0 || height <= 0) return { r: 255, g: 255, b: 255 };

  const samples: [number, number, number][] = [];
  const sample = (x: number, y: number): void => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const i = (y * width + x) * 4;
    samples.push([data[i] ?? 255, data[i + 1] ?? 255, data[i + 2] ?? 255]);
  };

  // Corner patches, as before — clamped, because the legacy version indexed
  // outside the buffer on images smaller than the patch and read pure white.
  const patchSize = Math.max(2, Math.min(6, Math.floor(Math.min(width, height) / 20)));
  const maxX = Math.max(0, width - patchSize);
  const maxY = Math.max(0, height - patchSize);
  for (const [cx, cy] of [
    [0, 0],
    [maxX, 0],
    [0, maxY],
    [maxX, maxY],
  ] as [number, number][]) {
    for (let dy = 0; dy < patchSize; dy++) {
      for (let dx = 0; dx < patchSize; dx++) sample(cx + dx, cy + dy);
    }
  }

  // …plus the rest of the border ring. Corners alone are four guesses; a sprite
  // parked on two of them outvotes the background.
  const stride = Math.max(1, Math.floor(Math.max(width, height) / 64));
  for (let x = 0; x < width; x += stride) {
    sample(x, 0);
    sample(x, height - 1);
  }
  for (let y = 0; y < height; y += stride) {
    sample(0, y);
    sample(width - 1, y);
  }

  return modalColour(samples);
}

/** Median of the largest group of mutually close samples. */
function modalColour(samples: readonly [number, number, number][]): RgbColor {
  if (samples.length === 0) return { r: 255, g: 255, b: 255 };

  // Densest sample first: the one with the most neighbours inside the radius.
  // Ties keep the earliest, so the result stays deterministic.
  let bestIndex = 0;
  let bestCount = -1;
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i];
    if (!a) continue;
    let count = 0;
    for (let j = 0; j < samples.length; j++) {
      const b = samples[j];
      if (!b) continue;
      const dr = a[0] - b[0];
      const dg = a[1] - b[1];
      const db = a[2] - b[2];
      if (dr * dr + dg * dg + db * db <= CLUSTER_RADIUS_SQ) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      bestIndex = i;
    }
  }

  const centre = samples[bestIndex] ?? [255, 255, 255];
  const members = samples.filter((s) => {
    const dr = s[0] - centre[0];
    const dg = s[1] - centre[1];
    const db = s[2] - centre[2];
    return dr * dr + dg * dg + db * db <= CLUSTER_RADIUS_SQ;
  });

  const rs = members.map((s) => s[0]).sort((a, b) => a - b);
  const gs = members.map((s) => s[1]).sort((a, b) => a - b);
  const bs = members.map((s) => s[2]).sort((a, b) => a - b);
  const mid = Math.floor(members.length / 2);
  return { r: rs[mid] ?? 255, g: gs[mid] ?? 255, b: bs[mid] ?? 255 };
}

export interface BackgroundRemovalOptions {
  /** 0–120 RGB euclidean tolerance for the flood fill. */
  tolerance: number;
  /**
   * Number of erosion passes after the flood fill (0–4). Each pass strips one
   * layer of background-tinted border pixels using 8-connected neighbours, at
   * progressively wider tolerance.
   */
  edgeTrim?: number;
  /**
   * Strength (0–100) of a black tint applied to the innermost ring of opaque
   * edge pixels to hide residual colour fringe.
   */
  innerStroke?: number;
  /** Also erase background-coloured pixels enclosed by a sprite silhouette. */
  removeEnclosedBackground?: boolean;
  /** Pre-sampled background; sampled from the corners when omitted. */
  background?: RgbColor;
}

// Sub-pass weights inside one `removeBackground` call. They sum to 1 so the
// caller sees a single monotonic ramp regardless of which passes are skipped.
const WEIGHT_PRECUT = 0.05;
const WEIGHT_FLOOD = 0.35;
const WEIGHT_ENCLOSED = 0.05;
const WEIGHT_ERODE = 0.25;
const WEIGHT_FEATHER = 0.25;
const WEIGHT_STROKE = 0.05;

/**
 * Background removal via corner-seeded BFS flood fill.
 * Works well for AI-generated sprites with solid / near-solid backgrounds.
 * Resolves to a new buffer with background pixels set to alpha=0.
 *
 * Chunked: every pass walks the image in bands, checks `context.signal`
 * between them, and yields to the host so a cancel lands inside 200 ms.
 */
export async function removeBackground(
  image: PixelBuffer,
  options: BackgroundRemovalOptions,
  context?: PassContext,
): Promise<PixelBuffer> {
  const { data, width, height } = image;
  const pixelCount = width * height;
  if (pixelCount === 0) return clonePixelBuffer(image);

  // Copying 67 MB in one go on a 4096² sheet is a ~30 ms task on its own, so
  // the copy rides along with the pre-cut scan, one band at a time.
  const output = new Uint8ClampedArray(pixelCount * 4);
  const result: PixelBuffer = { data: output, width, height };

  // If the image already has >10% transparent pixels, assume it's pre-cut.
  let existingAlpha = 0;
  await runInBands(
    height,
    bandRows(width, context),
    subContext(context, 0, WEIGHT_PRECUT),
    (fromRow, toRow) => {
      const start = fromRow * width * 4;
      const end = toRow * width * 4;
      output.set(data.subarray(start, end), start);
      for (let i = start + 3; i < end; i += 4) {
        if ((data[i] ?? 255) < 128) existingAlpha++;
      }
    },
  );
  if (existingAlpha / pixelCount > 0.1) {
    context?.onProgress?.(1);
    return result;
  }

  // ── Sample background colour from 4 corner patches ──────────────────
  const { r: bgR, g: bgG, b: bgB } = options.background ?? sampleBackgroundColor(image);

  // Relax tolerance for near-white backgrounds (JPG compression artifacts)
  const isNearWhite = bgR + bgG + bgB > 690;
  const effectiveTol = isNearWhite ? Math.max(options.tolerance, 42) : options.tolerance;
  const tolSq = effectiveTol * effectiveTol;

  await floodFillFromCorners(result, { r: bgR, g: bgG, b: bgB }, tolSq, context);

  // The exterior flood fill cannot reach background visible through a closed
  // silhouette (for example, the centre of a ring). Full chroma-key mode also
  // removes those remaining key-coloured pixels. Running this before edge
  // cleanup gives interior and exterior boundaries identical treatment.
  const enclosedStart = WEIGHT_PRECUT + WEIGHT_FLOOD;
  if (options.removeEnclosedBackground ?? true) {
    await runInBands(
      height,
      bandRows(width, context),
      subContext(context, enclosedStart, enclosedStart + WEIGHT_ENCLOSED),
      (fromRow, toRow) => {
        for (let idx = fromRow * width; idx < toRow * width; idx++) {
          const i4 = idx * 4;
          if ((output[i4 + 3] ?? 0) === 0) continue;

          const dr = (output[i4] ?? 0) - bgR;
          const dg = (output[i4 + 1] ?? 0) - bgG;
          const db = (output[i4 + 2] ?? 0) - bgB;
          if (dr * dr + dg * dg + db * db <= tolSq) {
            output[i4 + 3] = 0;
          }
        }
      },
    );
  }

  // ── Multi-pass edge erosion ───────────────────────────────────────────
  // Each pass scans every opaque pixel that borders a transparent one (8-conn).
  // If its color is close enough to the background it gets erased, exposing
  // the next layer for the following pass.  Tolerance widens slightly each
  // pass to handle progressive color-blending (anti-alias / JPEG artifacts).
  const erodeStart = enclosedStart + WEIGHT_ENCLOSED;
  const passes = Math.max(0, Math.round(options.edgeTrim ?? 1));
  for (let pass = 0; pass < passes; pass++) {
    // Widen tolerance each pass: ×1.25 / ×1.5 / ×1.75 / ×2.0 …
    const passMultSq = Math.pow(1.0 + 0.25 * (pass + 1), 2);
    const erodeTolSq = tolSq * passMultSq;
    const toErase: number[] = [];
    const share = WEIGHT_ERODE / passes;

    await runInBands(
      height,
      bandRows(width, context),
      subContext(context, erodeStart + share * pass, erodeStart + share * (pass + 1)),
      (fromRow, toRow) => {
        for (let y = fromRow; y < toRow; y++) {
          for (let x = 0; x < width; x++) {
            const idx = y * width + x;
            if ((output[idx * 4 + 3] ?? 0) === 0) continue; // already transparent

            // 8-connected neighbour check — catches diagonal corner fringe
            let hasTransNeighbour = false;
            for (let dy = -1; dy <= 1 && !hasTransNeighbour; dy++) {
              for (let dx = -1; dx <= 1 && !hasTransNeighbour; dx++) {
                if (dx === 0 && dy === 0) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                if ((output[(ny * width + nx) * 4 + 3] ?? 255) === 0) {
                  hasTransNeighbour = true;
                }
              }
            }

            if (!hasTransNeighbour) continue;

            const i4 = idx * 4;
            const dr = (output[i4] ?? 0) - bgR;
            const dg = (output[i4 + 1] ?? 0) - bgG;
            const db = (output[i4 + 2] ?? 0) - bgB;

            if (dr * dr + dg * dg + db * db <= erodeTolSq) {
              toErase.push(idx);
            }
          }
        }
      },
    );

    // Erasing after the full scan keeps a pass from cascading into itself.
    for (const idx of toErase) {
      output[idx * 4 + 3] = 0;
    }
  }

  // ── Anti-aliasing: Gaussian feather on the alpha boundary ────────────
  // For every opaque pixel that borders a transparent one, replace its alpha
  // with a 3×3 Gaussian-weighted average.  This creates a smooth 1-pixel
  // soft edge instead of a hard binary cut.
  //
  // The legacy pass copied the whole RGBA image to read pre-feather alpha; an
  // alpha plane carries the same information at a quarter of the memory, which
  // matters at 4096² where the copy alone was 67 MB.
  const featherStart = erodeStart + WEIGHT_ERODE;
  const nextAlpha = new Uint8ClampedArray(pixelCount);
  // Gaussian kernel weights: corners=1, edges=2, centre=4  (sum=16)
  const GW = [1, 2, 1, 2, 4, 2, 1, 2, 1] as const;

  await runInBands(
    height,
    bandRows(width, context),
    subContext(context, featherStart, featherStart + WEIGHT_FEATHER * 0.8),
    (fromRow, toRow) => {
      for (let y = fromRow; y < toRow; y++) {
        for (let x = 0; x < width; x++) {
          const idx = y * width + x;
          const alpha = output[idx * 4 + 3] ?? 0;
          nextAlpha[idx] = alpha;
          if (alpha === 0) continue; // skip already-transparent

          // Check 8-connected neighbours for any transparent pixel
          let hasTransNeighbour = false;
          outer: for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx;
              const ny = y + dy;
              if (nx < 0 || nx >= width || ny < 0 || ny >= height) {
                hasTransNeighbour = true;
                break outer;
              }
              if ((output[(ny * width + nx) * 4 + 3] ?? 255) === 0) {
                hasTransNeighbour = true;
                break outer;
              }
            }
          }

          if (!hasTransNeighbour) continue;

          // Gaussian-weighted average of alpha over 3×3 neighbourhood
          let alphaSum = 0;
          let weightSum = 0;
          let ki = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              const ny = y + dy;
              const w = GW[ki++] ?? 0;
              const na =
                nx < 0 || nx >= width || ny < 0 || ny >= height
                  ? 0
                  : (output[(ny * width + nx) * 4 + 3] ?? 0);
              alphaSum += na * w;
              weightSum += w;
            }
          }

          nextAlpha[idx] = Math.round(alphaSum / weightSum);
        }
      }
    },
  );

  await runInBands(
    height,
    bandRows(width, context),
    subContext(context, featherStart + WEIGHT_FEATHER * 0.8, featherStart + WEIGHT_FEATHER),
    (fromRow, toRow) => {
      for (let idx = fromRow * width; idx < toRow * width; idx++) {
        output[idx * 4 + 3] = nextAlpha[idx] ?? 0;
      }
    },
  );

  // ── Inner stroke: tint edge ring toward black ───────────────────────
  // Blends the RGB of every opaque pixel that borders a transparent pixel
  // toward (0,0,0) by `innerStroke`/100, masking residual background fringe.
  const strokeStart = featherStart + WEIGHT_FEATHER;
  const strokeStrength = Math.max(0, Math.min(100, options.innerStroke ?? 0)) / 100;
  if (strokeStrength > 0) {
    await runInBands(
      height,
      bandRows(width, context),
      subContext(context, strokeStart, strokeStart + WEIGHT_STROKE),
      (fromRow, toRow) => {
        for (let y = fromRow; y < toRow; y++) {
          for (let x = 0; x < width; x++) {
            const idx = y * width + x;
            if ((output[idx * 4 + 3] ?? 0) === 0) continue;

            let hasTransNeighbour = false;
            outer2: for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx >= width || ny < 0 || ny >= height) {
                  hasTransNeighbour = true;
                  break outer2;
                }
                if ((output[(ny * width + nx) * 4 + 3] ?? 255) === 0) {
                  hasTransNeighbour = true;
                  break outer2;
                }
              }
            }

            if (!hasTransNeighbour) continue;

            const i4 = idx * 4;
            output[i4] = Math.round((output[i4] ?? 0) * (1 - strokeStrength));
            output[i4 + 1] = Math.round((output[i4 + 1] ?? 0) * (1 - strokeStrength));
            output[i4 + 2] = Math.round((output[i4 + 2] ?? 0) * (1 - strokeStrength));
          }
        }
      },
    );
  }

  context?.onProgress?.(1);
  return result;
}

/**
 * BFS flood fill seeded from all 4 corners, erasing every connected pixel
 * within `tolSq` of the background colour.
 *
 * Chunked over queue entries rather than rows: the frontier decides the work,
 * not the scanline.
 */
async function floodFillFromCorners(
  image: PixelBuffer,
  background: RgbColor,
  tolSq: number,
  context?: PassContext,
): Promise<void> {
  const { data: output, width, height } = image;
  const pixelCount = width * height;
  // Yield first so the allocation below is not glued onto the previous pass's
  // slice. The buffers are deliberately *not* pre-warmed: `queue` is written
  // strictly sequentially as the frontier advances and `visited` follows that
  // same frontier, so both fault in gradually across the bands below. Touching
  // them up front would only commit pages this fill may never reach.
  await yieldToHost();
  const visited = new Uint8Array(pixelCount);
  // Pre-allocated queue avoids repeated array allocation
  const queue = new Int32Array(pixelCount);
  let head = 0;
  let tail = 0;

  const enqueue = (idx: number) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    queue[tail++] = idx;
  };

  // Seed the 4 corner pixels
  enqueue(0);
  enqueue(width - 1);
  enqueue((height - 1) * width);
  enqueue((height - 1) * width + width - 1);

  const floodContext = subContext(context, WEIGHT_PRECUT, WEIGHT_PRECUT + WEIGHT_FLOOD);
  const band = bandIndices(context);
  const sliceMs = context?.sliceMs ?? DEFAULT_SLICE_MS;
  let sliceStart = nowMs();

  while (head < tail) {
    throwIfCancelled(context);

    let steps = 0;
    while (head < tail && steps < band) {
      steps++;
      const idx = queue[head++] ?? 0;
      const i4 = idx * 4;
      const r = output[i4] ?? 0;
      const g = output[i4 + 1] ?? 0;
      const b = output[i4 + 2] ?? 0;

      const dr = r - background.r;
      const dg = g - background.g;
      const db = b - background.b;
      if (dr * dr + dg * dg + db * db > tolSq) continue;

      // Mark transparent
      output[i4 + 3] = 0;

      const x = idx % width;
      const y = (idx - x) / width;

      if (x > 0) enqueue(idx - 1);
      if (x < width - 1) enqueue(idx + 1);
      if (y > 0) enqueue(idx - width);
      if (y < height - 1) enqueue(idx + width);
    }

    // `head` only ever grows, so the ratio stays monotonic even though the
    // frontier size is unknowable up front.
    floodContext?.onProgress?.(Math.min(1, head / pixelCount));
    if (nowMs() - sliceStart >= sliceMs) {
      await yieldToHost();
      sliceStart = nowMs();
    }
  }

  floodContext?.onProgress?.(1);
}
