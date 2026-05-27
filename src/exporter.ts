import JSZip from 'jszip';
import type { SpriteData } from './types.js';

/**
 * Export all sprites to a ZIP file.
 * The canvas already has the export scale baked in (applied during processing).
 * Automatically downloads the ZIP.
 */
export async function exportSpritesAsZip(
  sprites: SpriteData[],
  _exportScale: number,
  archiveName: string,
): Promise<void> {
  const zip = new JSZip();

  for (const sprite of sprites) {
    const blob = await canvasToBlob(sprite.canvas);
    zip.file(`${sprite.name}.png`, blob);
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(zipBlob, `${archiveName}.zip`);
}

/**
 * Export a single sprite PNG. Canvas already has scale baked in.
 */
export async function exportSingleSprite(
  sprite: SpriteData,
  _exportScale: number,
): Promise<void> {
  const blob = await canvasToBlob(sprite.canvas);
  triggerDownload(blob, `${sprite.name}.png`);
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Canvas toBlob failed'));
    }, 'image/png');
  });
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
