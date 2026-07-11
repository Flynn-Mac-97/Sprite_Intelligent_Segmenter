import JSZip from 'jszip';
import type { SpriteData } from './types.js';
import { resolveExportScale, scaleNearest } from './processors/scaler.js';

/**
 * Export all sprites to a ZIP file.
 * Scaling is applied at export time so every active alternative follows the
 * same fixed or automatic nearest-neighbour policy.
 * Automatically downloads the ZIP.
 */
export async function exportSpritesAsZip(
  sprites: SpriteData[],
  exportScale: number | 'auto',
  archiveName: string,
): Promise<void> {
  const zip = new JSZip();

  for (const sprite of sprites) {
    const active = sprite.alternatives.find((alt) => alt.id === sprite.activeAlternativeId);
    const source = active?.canvas ?? sprite.canvas;
    const scale = resolveExportScale(source, exportScale);
    const output = scale === 1 ? source : scaleNearest(source, scale);
    const blob = await canvasToBlob(output);
    zip.file(`${sprite.name}.png`, blob);
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(zipBlob, `${archiveName}.zip`);
}

/**
 * Export a single sprite PNG with export-time scaling.
 */
export async function exportSingleSprite(
  sprite: SpriteData,
  exportScale: number | 'auto',
): Promise<void> {
  const active = sprite.alternatives.find((alt) => alt.id === sprite.activeAlternativeId);
  const source = active?.canvas ?? sprite.canvas;
  const scale = resolveExportScale(source, exportScale);
  const output = scale === 1 ? source : scaleNearest(source, scale);
  const blob = await canvasToBlob(output);
  triggerDownload(blob, `${sprite.name}.png`);
}

export async function exportRegenerationContext(
  sprite: SpriteData,
  prompt: string,
  styleReferences: { name: string; image: HTMLImageElement }[],
): Promise<void> {
  const zip = new JSZip();
  const active = sprite.alternatives.find((alt) => alt.id === sprite.activeAlternativeId);

  zip.file('prompt.txt', prompt);
  zip.file(`${sprite.name}_original.png`, await canvasToBlob(sprite.canvas));
  zip.file(`${sprite.name}_active.png`, await canvasToBlob(active?.canvas ?? sprite.canvas));

  for (let i = 0; i < styleReferences.length; i++) {
    const ref = styleReferences[i]!;
    const canvas = imageToCanvas(ref.image);
    zip.file(`style_refs/${String(i + 1).padStart(2, '0')}_${ref.name}.png`, await canvasToBlob(canvas));
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(zipBlob, `${sprite.name}_regeneration_context.zip`);
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Canvas toBlob failed'));
    }, 'image/png');
  });
}

function imageToCanvas(image: HTMLImageElement): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0);
  return canvas;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
