/**
 * SHA-256 over raw bytes, used for the manifest `sourceHash` and generation
 * provenance. Runs on the main thread and inside the worker; `crypto.subtle`
 * is available in both, and in node ≥ 19 so tests need no polyfill.
 */

const HEX = '0123456789abcdef';

/** Lowercase hex SHA-256 digest of the given bytes. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('crypto.subtle is unavailable — hashing needs a secure context.');
  }

  const digest = await subtle.digest('SHA-256', toBufferSource(bytes));
  const view = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    const byte = view[i] ?? 0;
    out += (HEX[byte >> 4] ?? '0') + (HEX[byte & 15] ?? '0');
  }
  return out;
}

/**
 * `crypto.subtle` only accepts views over a plain `ArrayBuffer`. A view over a
 * `SharedArrayBuffer` is copied out; everything else is re-wrapped in place, so
 * the common path never duplicates the bytes.
 */
function toBufferSource(bytes: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const buffer = view.buffer;
  return buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer, view.byteOffset, view.byteLength)
    : new Uint8Array(view);
}
