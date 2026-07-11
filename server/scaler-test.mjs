import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/processors/scaler.ts', import.meta.url), 'utf8');
const javascript = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`;
const { detectPixelArtScale, resolveExportScale } = await import(moduleUrl);

function makeCanvas(width, height, pixelAt) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = pixelAt(x, y);
      const i = (y * width + x) * 4;
      data.set([color[0], color[1], color[2], color[3] ?? 255], i);
    }
  }
  return {
    width,
    height,
    getContext: () => ({ getImageData: () => ({ data, width, height }) }),
  };
}

{
  const canvas = makeCanvas(64, 64, (x, y) =>
    ((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0)
      ? [230, 40, 70, 255]
      : [30, 80, 210, 255]);
  assert.equal(detectPixelArtScale(canvas), 0.25, 'should detect 4x pixel blocks');
  assert.equal(resolveExportScale(canvas, 'auto'), 0.25);
  assert.equal(resolveExportScale(canvas, 0.5), 0.5, 'fixed scale should be preserved');
}

{
  const canvas = makeCanvas(64, 64, (x, y) =>
    ((x + y) % 2 === 0) ? [255, 255, 255, 255] : [0, 0, 0, 255]);
  assert.equal(detectPixelArtScale(canvas), 1, 'native single-pixel art should stay at 1x');
}

console.log('Scaler tests passed');
