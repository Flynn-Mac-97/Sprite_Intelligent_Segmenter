import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

class TestImageData {
  constructor(data, width, height) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

globalThis.ImageData = TestImageData;

const source = fs.readFileSync(new URL('../src/processors/bgRemover.ts', import.meta.url), 'utf8');
const javascript = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`;
const { removeBackground } = await import(moduleUrl);

function makeImage(width, height, color) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = color[0];
    data[i * 4 + 1] = color[1];
    data[i * 4 + 2] = color[2];
    data[i * 4 + 3] = color[3] ?? 255;
  }
  return new ImageData(data, width, height);
}

function setPixel(image, x, y, color) {
  const i = (y * image.width + x) * 4;
  image.data[i] = color[0];
  image.data[i + 1] = color[1];
  image.data[i + 2] = color[2];
  image.data[i + 3] = color[3] ?? 255;
}

function alphaAt(image, x, y) {
  return image.data[(y * image.width + x) * 4 + 3];
}

function makeRing() {
  const image = makeImage(13, 13, [0, 255, 0, 255]);
  for (let y = 3; y <= 9; y++) {
    for (let x = 3; x <= 9; x++) setPixel(image, x, y, [220, 30, 40, 255]);
  }
  for (let y = 5; y <= 7; y++) {
    for (let x = 5; x <= 7; x++) setPixel(image, x, y, [0, 255, 0, 255]);
  }
  return image;
}

{
  const result = removeBackground(makeRing(), 8, 0, 0, true);
  assert.equal(alphaAt(result, 6, 6), 0, 'enclosed background should be transparent');
  assert.equal(alphaAt(result, 4, 4) > 0, true, 'sprite body should remain visible');
}

{
  const result = removeBackground(makeRing(), 8, 0, 0, false);
  assert.equal(alphaAt(result, 6, 6), 255, 'safe mode should preserve enclosed background');
}

{
  const image = makeRing();
  setPixel(image, 6, 6, [3, 249, 2, 255]);
  const result = removeBackground(image, 10, 0, 0, true);
  assert.equal(alphaAt(result, 6, 6), 0, 'tolerance should handle compressed enclosed background');
}

{
  const image = makeRing();
  setPixel(image, 4, 4, [0, 255, 0, 255]);
  const keyed = removeBackground(image, 8, 0, 0, true);
  const safe = removeBackground(image, 8, 0, 0, false);
  assert.equal(alphaAt(keyed, 4, 4), 0, 'full chroma key removes matching interior pixels');
  assert.equal(alphaAt(safe, 4, 4) > 0, true, 'toggle provides a safe mode for matching sprite details');
}

{
  const image = makeRing();
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 13; x++) setPixel(image, x, y, [0, 0, 0, 0]);
  }
  const result = removeBackground(image, 8, 0, 0, true);
  assert.equal(alphaAt(result, 6, 6), 255, 'pre-cut images should remain unchanged');
}

console.log('Background remover tests passed');
