/**
 * Handing bytes to the operator.
 *
 * Browser-only: object URLs and anchor clicks. Kept separate from `zip.ts` so
 * the archive builder can be unit-tested without a download side effect, and so
 * a caller that wants to keep the Blob (preview, IndexedDB) never triggers one.
 */

import { sanitiseFileBase } from '../manifest/build';
import { canvasToBlob, readPixels, writePixels } from './zip';
import { resolveExportScale, scaleNearest } from '../processors/scaler';

/**
 * How long the object URL is kept alive after the click. The download has to
 * start before the URL is revoked; the legacy exporter used the same delay and
 * it has never been observed to truncate a download.
 */
const REVOKE_DELAY_MS = 5_000;

/**
 * Save a Blob under `filename`.
 *
 * The anchor is attached to the document before clicking — a detached anchor is
 * ignored by Firefox — and removed immediately after, so nothing is left in the
 * DOM if the user cancels the save dialog.
 */
export function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
}

/**
 * Export one sprite as a PNG, applying the same export-time nearest-neighbour
 * policy the archive uses so a single-sprite save and a full export never
 * disagree about resolution.
 */
export async function exportSinglePng(
  canvas: HTMLCanvasElement,
  name: string,
  scale: number | 'auto',
): Promise<void> {
  const pixels = readPixels(canvas);
  const resolved = resolveExportScale(pixels, scale);
  const output = resolved === 1 ? canvas : writePixels(scaleNearest(pixels, resolved));
  const blob = await canvasToBlob(output);
  triggerDownload(blob, `${sanitiseFileBase(name)}.png`);
}
