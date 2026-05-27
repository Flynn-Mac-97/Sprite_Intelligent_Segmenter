/**
 * Scales a canvas using nearest-neighbour interpolation (pixel-art safe).
 * Returns a new canvas at the given integer scale.
 */
export function scaleNearest(source: HTMLCanvasElement, scale: number): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = Math.round(source.width * scale);
  out.height = Math.round(source.height * scale);
  const ctx = out.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(source, 0, 0, out.width, out.height);
  return out;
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
