# Sprite Intelligent Segmenter: Agent Onboarding

## What This App Does

Sprite Intelligent Segmenter is a browser-based TypeScript tool for turning sprite sheets or generated sprite images into individual exportable sprites.

Core workflow:

1. User uploads or drops a PNG/JPG/WEBP sprite sheet.
2. App removes near-solid background using corner-seeded flood fill.
3. App detects opaque connected components as sprite regions.
4. User previews detected sprites, selects/deselects them, renames them, and exports selected sprites as a ZIP of PNGs.
5. User can add non-destructive alternatives for each sprite, including imported/generated replacements.
6. Regeneration is designed for pixel-art enhancement through OpenAI image generation.

The app is currently frontend-heavy and local-first. There is no database.

## Main Files

- `index.html`: static UI markup.
- `styles/main.css`: all UI styling.
- `src/main.ts`: app entry point.
- `src/app.ts`: main UI/controller/state logic.
- `src/types.ts`: sprite, alternative, style reference, and processing option types.
- `src/processors/bgRemover.ts`: background sampling/removal, edge trim, feathering, inner stroke.
- `src/processors/slicer.ts`: connected-component sprite detection and region merging.
- `src/processors/scaler.ts`: canvas crop and nearest-neighbor scaling helpers.
- `src/exporter.ts`: ZIP/context export helpers.
- `server/openrouter-core.mjs`: OpenAI image generation logic (kept under its original filename for compatibility).
- `server/openrouter-server.mjs`: optional standalone OpenAI bridge on port `8787`.
- `server/dev-server.mjs`: fallback local dev server on port `5173` that serves TS directly and handles `/api/regenerate`.

## Current Run Commands

Recommended local dev server:

```powershell
npm.cmd run dev
```

This runs `server/dev-server.mjs`, serves `http://127.0.0.1:5173/`, transpiles TypeScript on demand, rewrites the bare `jszip` import to a local browser shim, and handles `/api/regenerate`. If port `5173` is busy, it tries the next available port and prints the URL.

For OpenAI from regions where browser proxy/VPN settings do not apply to Node, set proxy environment variables before launching:

```powershell
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
$env:HTTP_PROXY = "http://127.0.0.1:7890"
$env:NO_PROXY = "127.0.0.1,localhost"
npm.cmd run dev
```

The server scripts use Node's `--use-env-proxy` flag so outbound regeneration requests can honor those variables.

Vite dev server, useful when you specifically need Vite behavior:

```powershell
npm.cmd run dev:vite -- --host 127.0.0.1
```

Alias for the recommended local server:

```powershell
npm.cmd run dev:local
```

Optional standalone API bridge:

```powershell
npm.cmd run dev:api
```

Type check:

```powershell
npm.cmd exec tsc -- --noEmit
```

Production build:

```powershell
npm.cmd run build
```

## Regeneration State

Regeneration is non-destructive.

Each sprite has:

- `canvas`: original detected crop baseline.
- `alternatives`: list of original/imported/generated candidates.
- `activeAlternativeId`: controls what is previewed/exported.

The UI supports:

- OpenAI API key input saved to `localStorage`.
- Model input, defaulting to `gpt-image-2`.
- Intent presets: enhance faithfully, polish strongly, regenerate variant.
- Optional style reference uploads with thumbnail preview and remove buttons.
- Prompt preview/copy.
- Regeneration context ZIP export.
- Importing generated/reworked sprite images as alternatives.

OpenAI generation path:

- Frontend POSTs active sprite, style refs, prompt, model, size, quality, count, and saved key.
- Current fallback server endpoint is `/api/regenerate`.
- Standalone bridge endpoint is `http://127.0.0.1:8787/api/regenerate`.
- Server calls OpenAI `/images/edits` with the active sprite and up to 15 style references as multipart image inputs.

## Important Caveats

- Do not overwrite original sprite canvases when adding regeneration features. Always add alternatives.
- Keep regeneration separate from final export/downscale. The intended design is: preprocess/generate high-quality alternatives first, then choose active alternatives for final export.
- The prompt should stay pixel-art-focused but asset-agnostic. Avoid assuming sprites are characters, props, tiles, etc.
- The app has existing uncommitted changes. Do not revert user work.
- `node_modules/nanoid/.claude/` may appear as an unrelated untracked file.
- On this Windows machine, PowerShell may block `npm`; use `npm.cmd`.
- Vite may fail under sandboxed execution with config-loading permission errors. `dev:local` exists to recover a working browser app without Vite.

## Verification Before Handoff

At minimum, run:

```powershell
npm.cmd exec tsc -- --noEmit
node --check server\dev-server.mjs
node --check server\openrouter-core.mjs
node --check server\openrouter-server.mjs
```

If Vite permissions allow it, also run:

```powershell
npm.cmd run build
```
