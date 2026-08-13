import { type PixelBuffer, createPixelBuffer } from '../imageOps';

/**
 * Scales a buffer using nearest-neighbour interpolation (pixel-art safe).
 * Returns a new buffer at the given scale.
 *
 * Sampling matches a canvas `drawImage` with `imageSmoothingEnabled = false`:
 * the destination pixel centre is mapped back into the source, so integer
 * upscales duplicate exactly and downscales pick the block centre.
 */
export function scaleNearest(source: PixelBuffer, scale: number): PixelBuffer {
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const out = createPixelBuffer(width, height);
  if (source.width === 0 || source.height === 0) return out;

  for (let y = 0; y < height; y++) {
    const sy = Math.min(source.height - 1, Math.floor(((y + 0.5) * source.height) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(source.width - 1, Math.floor(((x + 0.5) * source.width) / width));
      const si = (sy * source.width + sx) * 4;
      const di = (y * width + x) * 4;
      out.data[di] = source.data[si] ?? 0;
      out.data[di + 1] = source.data[si + 1] ?? 0;
      out.data[di + 2] = source.data[si + 2] ?? 0;
      out.data[di + 3] = source.data[si + 3] ?? 0;
    }
  }

  return out;
}

/** Estimate an integer pixel-block upscale and return its inverse export scale. */
export function detectPixelArtScale(source: PixelBuffer): number {
  const { data, width, height } = source;
  if (width < 16 || height < 16) return 1;
  const runs: number[] = [];
  const sampleCount = Math.min(24, Math.max(8, Math.round(Math.min(width, height) / 24)));

  const keyAt = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    const a = data[i + 3] ?? 0;
    if (a < 32) return -1;
    return (
      (((data[i] ?? 0) >> 4) << 12) |
      (((data[i + 1] ?? 0) >> 4) << 8) |
      (((data[i + 2] ?? 0) >> 4) << 4) |
      (a >> 4)
    );
  };

  const collectLine = (length: number, keyForPosition: (position: number) => number) => {
    let previous = keyForPosition(0);
    let run = 1;
    for (let position = 1; position < length; position++) {
      const key = keyForPosition(position);
      if (key === previous) run++;
      else {
        if (previous !== -1 && run >= 2) runs.push(run);
        previous = key;
        run = 1;
      }
    }
    if (previous !== -1 && run >= 2) runs.push(run);
  };

  for (let i = 1; i <= sampleCount; i++) {
    const y = Math.min(height - 1, Math.floor((i * height) / (sampleCount + 1)));
    const x = Math.min(width - 1, Math.floor((i * width) / (sampleCount + 1)));
    collectLine(width, (position) => keyAt(position, y));
    collectLine(height, (position) => keyAt(x, position));
  }

  if (runs.length < 12) return 1;
  const maxCandidate = Math.min(128, Math.floor(Math.min(width, height) / 8));
  const candidates = [128, 96, 64, 48, 32, 24, 16, 12, 10, 8, 6, 5, 4, 3, 2].filter(
    (candidate) => candidate <= maxCandidate,
  );
  for (const candidate of candidates) {
    let aligned = 0;
    let considered = 0;
    for (const run of runs) {
      if (run < candidate) continue;
      considered++;
      const remainder = run % candidate;
      if (remainder <= 1 || candidate - remainder <= 1) aligned++;
    }
    if (considered >= 10 && aligned / considered >= 0.72) return 1 / candidate;
  }
  return 1;
}

/** Resolve the configured export scale, running detection only for `'auto'`. */
export function resolveExportScale(source: PixelBuffer, setting: number | 'auto'): number {
  return setting === 'auto' ? detectPixelArtScale(source) : setting;
}
