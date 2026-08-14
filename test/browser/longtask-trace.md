# Browser `longtask` trace — the 4096² sheet through the real worker

TARGET.md outcome 3's acceptance check, executed: *"Browser trace through the real
worker on the 4096² sheet with a `longtask` PerformanceObserver"*, threshold
*"No `longtask` over 50 ms in the browser during a full import"*.

That threshold was recorded in TARGET.md as **unmeasured**. It is measured now.

## Verdict

**FAIL.** Four full import→detect→export runs, four breaches per run at minimum.
Every run produced at least one task over 200 ms. The two offenders are in
different files and neither is the pixel core that `test/budgets.test.ts`
already covers.

| # | Worst task | Where | Every run? |
|---|---|---|---|
| 1 | **209 – 306 ms** | first band of the export measure pass, `src/ui/export.ts` | yes (4/4) |
| 2 | **82 – 107 ms** | `worker.postMessage(request)` in `src/core/pipelineClient.ts:71` — the `ImageBitmap` is cloned, not transferred | 3/4 over threshold, 4th at 47 ms |

Both are browser-level costs (structured clone, GPU readback), not React and not
dev-mode overhead, so a production build does not remove them — see *Limitations*.

## Measured distribution

Every `longtask` entry, in ms, in order, per run:

| Run | `longtask` entries > 50 ms | detect wall time | export wall time | tasks the 25 ms sampler saw stall > 50 ms | total stalled |
|---|---|---|---|---|---|
| 1 | 103, **220**, 50 | 1610 ms | 12 615 ms | 66 (58 in "Measuring sprites") | 4 336 ms |
| 2 | 63, **240**, 57, 52 | 1650 ms | 15 377 ms | 95 (82 in "Measuring sprites") | 6 454 ms |
| 3 | 82, 67, **209** | 1466 ms | 12 314 ms | 55 (52 in "Measuring sprites") | 3 842 ms |
| 4 | 107, **306** | 1768 ms | 12 178 ms | 57 (52 in "Measuring sprites") | 4 053 ms |

All four runs detected 256 regions and produced a valid archive
("Exported 256 sprites plus manifest.json"). Detection itself — the part
`test/budgets.test.ts` measures — is not the problem: 1.5–1.8 s wall, and it
contributes **no** `longtask` of its own, because the pixel work is in the worker
and the worker bands correctly.

The `longtask` count understates the damage. The 25 ms sampler (an interval that
can only tick when the loop is free — the browser analogue of the heartbeat in
`test/budgets.test.ts:109`) recorded 55–95 stalls over 50 ms per run, totalling
**3.8–6.5 seconds** of blocked main thread, over 90 % of it inside the export
measure pass. Those are mostly pairs of ~30 ms tasks, which `longtask` does not
report but a user still feels.

### Attribution, per offender

`long-animation-frame` (Chrome's LoAF, which names the script) resolved every one:

```
run 4:
  3895.4  d=107.7  blocking=57.7   script 107.7 ms  invoker=Promise.resolve         (no sourceURL)
  8884.8  d=307.2  blocking=257.0  script 306.6 ms  invoker=MessagePort.onmessage   /src/ui/export.ts
run 3:
  5042.7  d= 82.3  blocking=32.3   script  82.3 ms  invoker=Promise.resolve         (no sourceURL)
  9735.8  d= 71.3  blocking=21.3   script  67.3 ms  invoker=TimerHandler:setTimeout (harness-hosted click; see Limitations)
  9817.7  d=209.6  blocking=159.5  script 209.0 ms  invoker=MessagePort.onmessage   /src/ui/export.ts
```

**Offender 1 — the un-transferred sheet bitmap (decode phase, ~85 ms).**
Marks around the run-4 task, which starts at 3895.4 and runs 107 ms:

```
3853.3  import.change
3858.0  hash.start / 3858.2 hash.end          (sha256 of 288 KB: 0.2 ms)
3858.6  decode.start
3895.3  decode.end 4096x4096                  (createImageBitmap: ~37 ms, off-thread)
3895.9  worker.constructed
3896.0  worker.post.analyze   ← task continues another 106 ms inside postMessage
4002.x  (task ends)
4021.7  worker.progress.sampling@0.00
```

Only 0.7 ms separates the start of the task from the `postMessage` call, so the
remaining ~106 ms is the `postMessage` itself. Confirmed directly:

```
postMessage({b: bitmap4096})          → 83.9, 86.8, 85.3 ms   (structured clone, 64 MB)
postMessage({b: bitmap4096}, [bitmap]) → 0.0, 0.0, 0.0 ms     (transfer)
```

`src/core/pipelineClient.ts:47-49` states the choice and its reason ("The bitmap
is *not* transferred, so the caller keeps a usable copy for re-runs and for
drawing the untouched source"). The cost of that choice is ~85 ms of blocked main
thread on import, and again on every "Re-run detection".

**Offender 2 — `getImageData` in the export measure pass (209–306 ms, then a
sustained stream).** LoAF names `/src/ui/export.ts` and the per-call instrument
names the exact call. Wrapping `CanvasRenderingContext2D.prototype` for one full
run:

| call | count | total | median | p95 | max |
|---|---|---|---|---|---|
| `getImageData` | 512 | **3 530 ms** | 5.5 ms | 14.9 ms | **288.1 ms** |
| `drawImage` | 806 | 82 ms | 0.1 ms | — | — |
| `putImageData` | 256 | 12 ms | — | — | — |
| `document.createElement('canvas')` | 769 | 6 ms | — | — | — |

All 512 `getImageData` calls happen **after** the Export click; zero before.
That is two readbacks per sprite: `readPixels(canvas)` in the measure pass
(`src/ui/export.ts:130`) and a second one in the archive (`src/core/export/zip.ts:145,297`).
The single 288.1 ms call is the second sprite of the run and sits exactly inside
the 306 ms `longtask` — a first-readback GPU pipeline flush. After it, the median
settles to 5.5 ms per call, which is what produces the 50–67 ms bands that follow.

Two costs were **excluded** by measurement, so nobody spends a cycle on them:

- `resolveExportScale` / `detectPixelArtScale` on `'auto'` (the default): median
  **0.1 ms** per sprite, ~26 ms for 256. Not a factor.
- the canvas round-trip in the abstract: a locally-made 204×204 `ImageBitmap`
  costs **1.2 ms** median for `createElement` + `drawImage` + `getImageData`
  (~307 ms projected for 256). The real crops cost 5.5 ms median because they are
  worker-produced (`bitmapFromPixels` → `OffscreenCanvas.transferToImageBitmap`)
  and transferred across threads.

**Not an offender — the mount commit.** `src/ui/panels/SpriteGrid.tsx:58-62`
splits the mount over two ticks, and it works: the card mount produced **no**
`longtask` in any run. What it did produce was two consecutive LoAF frames of
57–89 ms with *no script attribution at all* (render/raster, not JS) and a
sampler stall of 68–77 ms as `cards` went 0 → 12. Note **12**: the grid is
virtualised and only 12 cards mount in a 1400×893 window, so "React commit of N
cards" is a commit of 12, not 256. A larger window mounts more and this number
will move.

## Environment

- Machine: Windows 11, 16 logical cores. TARGET.md's reference machine is a
  **4-core** laptop, so these numbers are a floor, not a worst case.
- Chrome, current stable, via the existing Vite dev server on
  `http://localhost:5173` (`/@vite/client` present — dev build, StrictMode on).
- Sheet: 4096×4096 RGBA PNG, 287 882 bytes, 256 frames — the same buffer
  `test/support/referenceSheet.ts` builds, same seeded PRNG, encoded with the
  same dependency-free encoder as `tools/make-fixtures.mjs`.
- Sheet location: `test/browser/reference-4096.png` (288 KB — small because the
  content is flat colour; it is served by Vite at `/test/browser/reference-4096.png`,
  which is how the harness loads it). Regenerate with the script in step 0.

## How to repeat this

### Step 0 — generate the sheet

`node make-reference-sheet.mjs test/browser/reference-4096.png`, where the script
is the PNG encoder from `tools/make-fixtures.mjs` driven by the sheet from
`test/support/referenceSheet.ts`:

```js
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}
function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const REFERENCE_SIDE = 4096, FRAMES_PER_SIDE = 16, SPRITE = 200;
const CELL = REFERENCE_SIDE / FRAMES_PER_SIDE;
const BACKGROUND = { r: 24, g: 26, b: 32 };
function prng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x1_0000_0000; }; }
function referenceSheet() {
  const side = REFERENCE_SIDE;
  const data = new Uint8Array(side * side * 4);
  for (let i = 0; i < side * side; i++) { data[i*4] = BACKGROUND.r; data[i*4+1] = BACKGROUND.g; data[i*4+2] = BACKGROUND.b; data[i*4+3] = 255; }
  const random = prng(20260813), radius = SPRITE / 2, inset = Math.floor((CELL - SPRITE) / 2);
  for (let row = 0; row < FRAMES_PER_SIDE; row++) for (let column = 0; column < FRAMES_PER_SIDE; column++) {
    const originX = column * CELL + inset, originY = row * CELL + inset;
    const r = 60 + Math.floor(random() * 180), g = 60 + Math.floor(random() * 180), b = 60 + Math.floor(random() * 180);
    for (let y = 0; y < SPRITE; y++) for (let x = 0; x < SPRITE; x++) {
      const dx = x - radius, dy = y - radius;
      if (dx * dx + dy * dy > radius * radius) continue;
      const i = ((originY + y) * side + originX + x) * 4;
      data[i] = r; data[i+1] = g; data[i+2] = b; data[i+3] = 255;
    }
    for (let y = 60; y < 100; y++) for (let x = 60; x < 140; x++) {
      const i = ((originY + y) * side + originX + x) * 4;
      data[i] = 16; data[i+1] = 16; data[i+2] = 20; data[i+3] = 255;
    }
  }
  return { data, width: side, height: side };
}

const out = path.resolve(process.argv[2] ?? 'reference-4096.png');
writeFileSync(out, encodePng(referenceSheet()));
```

### Step 1 — get a window that is actually rendering

**This step is not optional and it is the easiest thing to get wrong.** An
automated Chrome tab is very often `document.visibilityState === 'hidden'`
(occluded window, or not the active tab). A hidden page:

- clamps `setInterval` to 1000 ms, so any sampler is worthless;
- never fires `requestAnimationFrame`, so **no `long-animation-frame` entries at
  all** and no render/raster cost is included anywhere;
- produced **0 `longtask` entries** across an entire import here, while the loop
  was demonstrably blocked — i.e. it silently reports a pass.

The first run of this exercise was discarded for exactly that reason. Check
before believing anything:

```js
document.visibilityState === 'visible' && await new Promise(r => { requestAnimationFrame(() => r(true)); setTimeout(() => r(false), 600) })
```

If the automated tab is hidden, open a real popup window from it — a new window
comes to the front and renders — and drive that same-origin from the opener:

```js
// in the automated tab: window.open needs a user gesture, so arm it on a click
window.__mk = () => { window.__pop = window.open('http://localhost:5173/', 'ltrun', 'popup=yes,width=1400,height=950,left=30,top=30'); };
document.addEventListener('click', window.__mk, { once: true });
// …then click anywhere inert on the page. Verify:
window.__pop.document.visibilityState  // → 'visible'
```

Everything below runs in the opener and takes the popup's window object `W` as
its target, so every clock, timer and observer belongs to the page under test.

### Step 2 — the harness

Injected into the opener as `window.__mkTrace`, then `const T = __mkTrace(window.__pop)`.
It registers the observers **before** anything is imported, and instruments only
async boundaries (so the instrument itself never lands inside a measured task).

```js
window.__mkTrace = function (W) {
  const T = { marks: [], long: [], loaf: [], events: [], lagEvents: [], notes: [], done: false, error: null, worstLag: 0 };
  const round = (n) => Math.round(n * 10) / 10;
  const now = () => W.performance.now();
  const mark = (label) => T.marks.push({ t: round(now()), label });
  T.mark = mark;

  // 1. Observers, registered before any import work starts.
  new W.PerformanceObserver((l) => {
    for (const e of l.getEntries()) T.long.push({
      start: round(e.startTime), dur: round(e.duration),
      attr: (e.attribution || []).map((a) => a.containerType + '|' + (a.containerName || '-') + '|' + (a.containerSrc || '-')).join(' ; ')
    });
  }).observe({ entryTypes: ['longtask'] });

  try {
    new W.PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        if (e.duration < 50) continue;
        T.loaf.push({
          start: round(e.startTime), dur: round(e.duration), blocking: round(e.blockingDuration || 0),
          renderMs: e.renderStart ? round(e.startTime + e.duration - e.renderStart) : 0,
          styleLayoutMs: e.styleAndLayoutStart ? round(e.startTime + e.duration - e.styleAndLayoutStart) : 0,
          scripts: [...(e.scripts || [])].map((s) => ({
            dur: round(s.duration), invoker: s.invoker, type: s.invokerType,
            src: (s.sourceURL || '').replace(W.location.origin, ''), fn: s.sourceFunctionName,
            forced: round(s.forcedStyleAndLayoutDuration || 0)
          })).sort((a, b) => b.dur - a.dur).slice(0, 4)
        });
      }
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch (err) { T.notes.push('no long-animation-frame: ' + err.message); }

  try {
    new W.PerformanceObserver((l) => {
      for (const e of l.getEntries()) T.events.push({
        name: e.name, start: round(e.startTime), dur: round(e.duration),
        delay: round(e.processingStart - e.startTime), handler: round(e.processingEnd - e.processingStart)
      });
    }).observe({ type: 'event', durationThreshold: 16, buffered: true });
  } catch (err) { T.notes.push('no event timing: ' + err.message); }

  // 2. Phase instrumentation, on async boundaries only.
  const cib = W.createImageBitmap;
  W.createImageBitmap = function (...a) {
    mark('decode.start');
    return cib.apply(W, a).then((b) => { mark('decode.end ' + b.width + 'x' + b.height); return b; });
  };
  const dig = W.crypto.subtle.digest.bind(W.crypto.subtle);
  W.crypto.subtle.digest = (alg, data) => { mark('hash.start'); return dig(alg, data).then((d) => { mark('hash.end'); return d; }); };

  const OW = W.Worker;
  W.Worker = class extends OW {
    constructor(url, opts) {
      super(url, opts);
      mark('worker.constructed');
      const post = OW.prototype.postMessage.bind(this);
      this.postMessage = (m, t) => { mark('worker.post.' + (m && m.type)); return post(m, t); };
      OW.prototype.addEventListener.call(this, 'message', (ev) => {
        const d = ev.data || {};
        if (d.type === 'progress') mark('worker.progress.' + d.stage + '@' + d.ratio.toFixed(2));
        else if (d.type === 'result') mark('worker.result regions=' + d.regions.length);
        else mark('worker.' + d.type);
      });
    }
  };

  // 3. Out-of-task sampler: phase text, mounted card count, loop lag.
  const statusText = () => { const el = W.document.querySelector('.statusbar__line'); return el ? el.textContent : ''; };
  const cardCount = () => W.document.querySelectorAll('[data-sprite-id]').length;
  T.statusText = statusText;
  let last = now();
  const seen = { text: '', cards: -1 };
  T.timer = W.setInterval(() => {
    const t = now(), gap = t - last; last = t;
    if (gap > T.worstLag) T.worstLag = round(gap);
    const s = statusText(), c = cardCount();
    if (gap > 50) T.lagEvents.push({ endedAt: round(t), gap: round(gap), status: s, cards: c });
    if (s !== seen.text) { seen.text = s; mark('status: ' + s); }
    if (c !== seen.cards) { seen.cards = c; mark('cards=' + c); }
  }, 25);

  // 4. The run: import through the real DropZone input, then the real Export button.
  const sleep = (ms) => new Promise((r) => W.setTimeout(r, ms));
  const waitFor = async (fn, limit) => {
    const until = now() + limit;
    while (now() < until) { if (fn()) return true; await sleep(50); }
    throw new Error('timed out; status: ' + statusText());
  };

  T.run = async function () {
    mark('run.begin');
    const res = await W.fetch('/test/browser/reference-4096.png');
    const blob = await res.blob();
    T.pngBytes = blob.size;
    const file = new W.File([blob], 'reference-4096.png', { type: 'image/png' });
    const input = W.document.querySelector('input[type=file]');
    if (!input) throw new Error('no file input on the page');
    const dt = new W.DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    await sleep(300);
    mark('import.change');
    input.dispatchEvent(new W.Event('change', { bubbles: true }));
    await waitFor(() => /detected/.test(statusText()), 180000);
    T.detectStatus = statusText();
    mark('detect.done');
    await sleep(3000);
    T.cardsMounted = cardCount();
    const btn = [...W.document.querySelectorAll('button')].find((b) => /Export \d+ selected/.test(b.textContent || ''));
    if (!btn) throw new Error('no export button; status: ' + statusText());
    T.exportLabel = btn.textContent.trim();
    mark('export.click');
    btn.click();
    await waitFor(() => /Exported|failed|Cancelled/.test(statusText()), 900000);
    T.exportStatus = statusText();
    mark('export.done');
    await sleep(1500);
    T.done = true;
  };
  T.start = function () { T.run().catch((e) => { T.error = String((e && e.message) || e); T.done = true; }); return 'started'; };
  T.phaseOf = function (a, b) {
    let after = '(start)', before = '(end)';
    for (const m of T.marks) if (m.t <= a) after = m.label;
    for (const m of T.marks) if (m.t >= b) { before = m.label; break; }
    return { after, before };
  };
  T.summary = function () {
    return {
      done: T.done, error: T.error, pngBytes: T.pngBytes, detectStatus: T.detectStatus,
      exportLabel: T.exportLabel, exportStatus: T.exportStatus, cardsMounted: T.cardsMounted,
      viewport: W.innerWidth + 'x' + W.innerHeight, vis: W.document.visibilityState,
      longtaskCount: T.long.length,
      worstLongtask: T.long.reduce((m, e) => Math.max(m, e.dur), 0),
      worstSamplerLag: T.worstLag, notes: T.notes,
      longtasks: T.long.map((e) => Object.assign({}, e, T.phaseOf(e.start, e.start + e.dur)))
    };
  };
  return T;
};
```

The import is driven through the real hidden `<input type="file">` that
`src/ui/panels/DropZone.tsx:71-81` renders, with a real `File` built from the
served PNG, so `App.runAnalyze` → `createImageBitmap` → `analyze()` → the real
`pipeline.worker.ts` → `spritesFromResult` → the real `runExport` all run
untouched. **No source file is modified by any of this.**

### Step 3 — run it, three or more times

```js
// once per run, from a freshly reloaded popup:
window.__pop.location.reload();
// …wait for readyState complete and for input[type=file] to exist…
const T = window.__mkTrace(window.__pop);
T.start();
// …poll T.done…
T.summary()
```

Reload between runs. Do not reuse a page that has already imported: the second
import re-enters through a different UI state and the worker is already warm.

### Step 4 — the two micro-benchmarks that pin the attribution

Clone vs transfer of the sheet bitmap (run against a freshly loaded popup):

```js
const blob = await (await W.fetch('/test/browser/reference-4096.png')).blob();
const sink = new W.Worker(W.URL.createObjectURL(new W.Blob(
  ['self.onmessage = (e) => { const b = e.data && e.data.b; if (b && b.close) b.close(); };'],
  { type: 'text/javascript' })));
for (let i = 0; i < 3; i++) {
  const a = await W.createImageBitmap(blob);
  let t = W.performance.now(); sink.postMessage({ b: a });        // clone  → 83.9 / 86.8 / 85.3 ms
  console.log('clone', W.performance.now() - t); a.close();
  const b = await W.createImageBitmap(blob);
  t = W.performance.now(); sink.postMessage({ b }, [b]);          // transfer → 0.0 / 0.0 / 0.0 ms
  console.log('transfer', W.performance.now() - t);
}
```

Per-call canvas accounting during a real export — wrap the prototype before the
run, read the totals after:

```js
const calls = { getImageData: [], drawImage: [], putImageData: [] };
const proto = W.CanvasRenderingContext2D.prototype;
for (const name of ['drawImage', 'getImageData', 'putImageData']) {
  const orig = proto[name];
  proto[name] = function (...a) {
    const t = W.performance.now(); const r = orig.apply(this, a);
    calls[name].push([Math.round(t), Math.round((W.performance.now() - t) * 100) / 100]);
    return r;
  };
}
```

## What a fix would have to target

Not the pixel core — `removeBackground` and `sliceSprites` never appeared in any
trace, and detection contributed no `longtask` at all. In order of payoff:

1. **`src/core/pipelineClient.ts:70-71` — transfer the bitmap, or send pixels
   instead.** ~85 ms, every import and every re-run, for a copy the module comment
   says is kept deliberately. If the caller genuinely needs its own copy, the
   cheap version is to transfer and have the worker send a bitmap back, or to keep
   the `Blob`/`File` and re-decode lazily. The measured cost of transferring is
   0.0 ms.
2. **`src/ui/export.ts:129-136` + `src/core/export/zip.ts:145,297` — stop reading
   every sprite back through `getImageData`.** 512 readbacks, 3 530 ms, and the
   first one alone is a 288 ms task. Two sub-problems: the pixels are read
   **twice** per sprite (measure pass and archive) where once would do, and the
   read itself is a cross-thread GPU readback because the crops arrive as
   worker-produced `ImageBitmap`s. Having the worker return `ImageData`/
   `PixelBuffer` for the crops — or doing the readback inside the worker on an
   `OffscreenCanvas` — removes the main-thread readback entirely. Note this is the
   exact seam where `src/ui/sprites.ts:131-141` optimised *away* a copy burst by
   keeping `ImageBitmap`s: that decision was right for mount and is what costs the
   export 3.5 s. The two comments each assume the other file's representation
   (`zip.ts:404-406` says "the UI already holds canvases … so the common path is a
   no-op" — for detected sprites it never is).
3. **Band by time, not by sprite.** `src/ui/export.ts:112` checks the 8 ms slice
   budget *between* sprites, so one 288 ms sprite overshoots the band by 280 ms and
   nothing can interrupt it. Even with (2) fixed, a 5.5 ms readback ×N inside one
   band is what produced the 50–67 ms tasks; the check needs to bound the work it
   is about to start, not the work it has already done.

## Never let an export reach the disk

The runs above wrote real ZIP files into the operator's Downloads folder. That
only worked because this Chrome profile has *Ask where to save each file*
turned off. With it on, the export opens a native save dialog, which blocks the
tab, cannot be seen or dismissed by the extension, and turns a passing run into
a hang or a false result.

Do not depend on a browser setting. Intercept the download before it happens and
assert on the bytes instead — the Blob is the thing worth checking anyway:

```js
window.__downloads = [];
const realCreate = URL.createObjectURL;
URL.createObjectURL = (blob) => {
  window.__downloads.push({ size: blob.size, type: blob.type });
  return realCreate.call(URL, blob);
};
const realClick = HTMLAnchorElement.prototype.click;
HTMLAnchorElement.prototype.click = function () {
  if (this.download) return;          // swallow the save, keep everything else
  return realClick.call(this);
};
```

Then assert against `window.__downloads`: one entry, `application/zip`, and a
plausible size. Restore both functions when finished. Every timing number in
this document remains valid under the stub, because the cost is in measuring,
cropping, encoding and compressing — all of which still run. Only the final
handoff to the browser's download manager is suppressed.

## Limitations, stated so they are not discovered later

- **Dev build.** Measured against the Vite dev server with `StrictMode` on, so
  React render work is roughly doubled and unminified. This inflates the mount
  frames and the 63/67 ms export-click tasks. It does **not** inflate the two
  headline offenders: an 85 ms structured clone and a 288 ms `getImageData` are
  browser-level costs that a production build does not change. A production-build
  re-run would sharpen the React numbers, not the verdict.
- **Faster than the reference machine.** 16 cores against TARGET.md's 4-core
  baseline. The breaches are floors.
- **Synthetic click.** `btn.click()` is not trusted input, so `event`-timing
  produced no entries ≥16 ms and there is no INP number here. The click handler's
  cost shows up instead as a `TimerHandler:setTimeout` task (63–67 ms) hosted by
  the harness's own `sleep`. A pointer-driven run would move that time into an
  `event` entry of about the same size.
- **12 cards, not 256.** The grid is virtualised and the window was 1400×893.
  A maximised window on a large display mounts more cards and the mount cost will
  rise; it was not the binding constraint here, but it is not measured at scale.
- **One sheet shape.** 256 equal frames. A sheet with one enormous sprite would
  move the cost into the crop path instead, which this run does not exercise.
- The 25 ms sampler's gaps are an upper bound on any single task (a gap is
  `interval + task`), which is why the `longtask` list, not the sampler, is what
  the verdict is stated against.
