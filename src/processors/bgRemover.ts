/**
 * Background removal via corner-seeded BFS flood fill.
 * Works well for AI-generated sprites with solid / near-solid backgrounds.
 * Returns a new ImageData with background pixels set to alpha=0.
 *
 * @param edgeTrim  Number of erosion passes after the flood fill (0–4).
 *                  Each pass strips one layer of background-tinted border pixels
 *                  using 8-connected neighbours, at progressively wider tolerance.
 */
export function removeBackground(
  imageData: ImageData,
  tolerance: number,
  edgeTrim = 1,
): ImageData {
  const { data, width, height } = imageData;
  const output = new Uint8ClampedArray(data);

  // If the image already has >10% transparent pixels, assume it's pre-cut.
  let existingAlpha = 0;
  for (let i = 3; i < data.length; i += 4) {
    if ((data[i] ?? 255) < 128) existingAlpha++;
  }
  if (existingAlpha / (width * height) > 0.1) {
    return new ImageData(output, width, height);
  }

  // ── Sample background colour from 4 corner patches ──────────────────
  const patchSize = Math.max(2, Math.min(6, Math.floor(Math.min(width, height) / 20)));
  const corners: [number, number][] = [
    [0, 0],
    [width - patchSize, 0],
    [0, height - patchSize],
    [width - patchSize, height - patchSize],
  ];

  const samples: [number, number, number][] = [];
  for (const [cx, cy] of corners) {
    for (let dy = 0; dy < patchSize; dy++) {
      for (let dx = 0; dx < patchSize; dx++) {
        const i = ((cy + dy) * width + (cx + dx)) * 4;
        samples.push([data[i] ?? 255, data[i + 1] ?? 255, data[i + 2] ?? 255]);
      }
    }
  }

  // Use median for robustness against sprites overlapping corners
  const rs = samples.map((s) => s[0]).sort((a, b) => a - b);
  const gs = samples.map((s) => s[1]).sort((a, b) => a - b);
  const bs = samples.map((s) => s[2]).sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  const bgR = rs[mid] ?? 255;
  const bgG = gs[mid] ?? 255;
  const bgB = bs[mid] ?? 255;

  // Relax tolerance for near-white backgrounds (JPG compression artifacts)
  const isNearWhite = bgR + bgG + bgB > 690;
  const effectiveTol = isNearWhite ? Math.max(tolerance, 42) : tolerance;
  const tolSq = effectiveTol * effectiveTol;

  // ── BFS flood fill seeded from all 4 corners ─────────────────────────
  const pixelCount = width * height;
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

  while (head < tail) {
    const idx = queue[head++]!;
    const i4 = idx * 4;
    const r = output[i4] ?? 0;
    const g = output[i4 + 1] ?? 0;
    const b = output[i4 + 2] ?? 0;

    const dr = r - bgR;
    const dg = g - bgG;
    const db = b - bgB;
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

  // ── Multi-pass edge erosion ───────────────────────────────────────────
  // Each pass scans every opaque pixel that borders a transparent one (8-conn).
  // If its color is close enough to the background it gets erased, exposing
  // the next layer for the following pass.  Tolerance widens slightly each
  // pass to handle progressive color-blending (anti-alias / JPEG artifacts).
  const passes = Math.max(0, Math.round(edgeTrim));
  for (let pass = 0; pass < passes; pass++) {
    // Widen tolerance each pass: ×1.25 / ×1.5 / ×1.75 / ×2.0 …
    const passMultSq = Math.pow(1.0 + 0.25 * (pass + 1), 2);
    const erodeTolSq = tolSq * passMultSq;
    const toErase: number[] = [];

    for (let idx = 0; idx < pixelCount; idx++) {
      if ((output[idx * 4 + 3] ?? 0) === 0) continue; // already transparent

      const x = idx % width;
      const y = (idx - x) / width;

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

    for (const idx of toErase) {
      output[idx * 4 + 3] = 0;
    }
  }

  return new ImageData(output, width, height);
}
