/**
 * Scales a canvas using nearest-neighbour interpolation (pixel-art safe).
 * Returns a new canvas at the given integer scale.
 */
export function scaleNearest(source: HTMLCanvasElement, scale: number): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(source.width * scale));
  out.height = Math.max(1, Math.round(source.height * scale));
  const ctx = out.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(source, 0, 0, out.width, out.height);
  return out;
}

/** Estimate an integer pixel-block upscale and return its inverse export scale. */
export function detectPixelArtScale(source: HTMLCanvasElement): number {
  const { width, height } = source;
  if (width < 16 || height < 16) return 1;
  const ctx = source.getContext('2d');
  if (!ctx) return 1;
  const data = ctx.getImageData(0, 0, width, height).data;
  const runs: number[] = [];
  const sampleCount = Math.min(24, Math.max(8, Math.round(Math.min(width, height) / 24)));

  const keyAt = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    const a = data[i + 3] ?? 0;
    if (a < 32) return -1;
    return (((data[i] ?? 0) >> 4) << 12)
      | (((data[i + 1] ?? 0) >> 4) << 8)
      | (((data[i + 2] ?? 0) >> 4) << 4)
      | (a >> 4);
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
    const y = Math.min(height - 1, Math.floor(i * height / (sampleCount + 1)));
    const x = Math.min(width - 1, Math.floor(i * width / (sampleCount + 1)));
    collectLine(width, (position) => keyAt(position, y));
    collectLine(height, (position) => keyAt(x, position));
  }

  if (runs.length < 12) return 1;
  const maxCandidate = Math.min(128, Math.floor(Math.min(width, height) / 8));
  const candidates = [128, 96, 64, 48, 32, 24, 16, 12, 10, 8, 6, 5, 4, 3, 2]
    .filter((candidate) => candidate <= maxCandidate);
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

export function resolveExportScale(source: HTMLCanvasElement, setting: number | 'auto'): number {
  return setting === 'auto' ? detectPixelArtScale(source) : setting;
}

/**
 * Crop a region from an ImageData into a new canvas, preserving transparency.
 */
export function cropToCanvas(
  imageData: ImageData,
  x: number,
  y: number,
  w: number,
  h: number,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // Put the full image into an offscreen canvas then draw cropped region
  const tmp = document.createElement('canvas');
  tmp.width = imageData.width;
  tmp.height = imageData.height;
  tmp.getContext('2d')!.putImageData(imageData, 0, 0);

  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, x, y, w, h, 0, 0, w, h);
  return canvas;
}
