import type { SpriteData, ProcessingOptions } from './types.js';
import { removeBackground } from './processors/bgRemover.js';
import { sliceSprites, isUniformGrid } from './processors/slicer.js';
import { cropToCanvas, scaleNearest } from './processors/scaler.js';
import { exportSpritesAsZip } from './exporter.js';

// ── Palette for bounding-box overlay colours ─────────────────────────────
const BOX_COLOURS = [
  '#5af0c0', '#a57dff', '#ff9f5a', '#5ab4ff',
  '#ff5a9f', '#d4ff5a', '#ff5a5a', '#5affb0',
];

// ── App state ─────────────────────────────────────────────────────────────
interface AppState {
  originalImage: HTMLImageElement | null;
  processedImageData: ImageData | null;
  sprites: SpriteData[];
  sourceFilename: string;
  options: ProcessingOptions;
}

export class App {
  private state: AppState = {
    originalImage: null,
    processedImageData: null,
    sprites: [],
    sourceFilename: 'sprites',
    options: {
      backgroundTolerance: 35,
      minSpriteSize: 64,
      padding: 2,
      mergeGap: 4,
      exportScale: 1,
      edgeTrim: 1,
    },
  };

  // ── Element references ──────────────────────────────────────────────────
  private els = {
    dropzone:          this.q<HTMLElement>('#dropzone'),
    fileInput:         this.q<HTMLInputElement>('#fileInput'),
    browseBtn:         this.q<HTMLButtonElement>('#browseBtn'),
    controlsBar:       this.q<HTMLElement>('#controlsBar'),
    processingOverlay: this.q<HTMLElement>('#processingOverlay'),
    processingStatus:  this.q<HTMLElement>('#processingStatus'),
    workspace:         this.q<HTMLElement>('#workspace'),
    previewCanvas:     this.q<HTMLCanvasElement>('#previewCanvas'),
    imageDims:         this.q<HTMLElement>('#imageDims'),
    spriteGrid:        this.q<HTMLElement>('#spriteGrid'),
    spriteCount:       this.q<HTMLElement>('#spriteCount'),
    emptyHint:         this.q<HTMLElement>('#emptyHint'),
    exportBtn:         this.q<HTMLButtonElement>('#exportBtn'),
    selectAllBtn:      this.q<HTMLButtonElement>('#selectAllBtn'),
    selectNoneBtn:     this.q<HTMLButtonElement>('#selectNoneBtn'),
    selectionLabel:    this.q<HTMLElement>('#selectionLabel'),
    reprocessBtn:      this.q<HTMLButtonElement>('#reprocessBtn'),
    newImageBtn:       this.q<HTMLButtonElement>('#newImageBtn'),
    toleranceSlider:   this.q<HTMLInputElement>('#toleranceSlider'),
    toleranceValue:    this.q<HTMLElement>('#toleranceValue'),
    mergePxSlider:     this.q<HTMLInputElement>('#mergePxSlider'),
    mergePxValue:      this.q<HTMLElement>('#mergePxValue'),
    paddingSlider:     this.q<HTMLInputElement>('#paddingSlider'),
    paddingValue:      this.q<HTMLElement>('#paddingValue'),
    edgeTrimSlider:    this.q<HTMLInputElement>('#edgeTrimSlider'),
    edgeTrimValue:     this.q<HTMLElement>('#edgeTrimValue'),
    minSizeBtns:       this.q<HTMLElement>('#minSizeBtns'),
    scaleSelect:       this.q<HTMLSelectElement>('#scaleSelect'),
    prefixInput:       this.q<HTMLInputElement>('#prefixInput'),
    applyPrefixBtn:    this.q<HTMLButtonElement>('#applyPrefixBtn'),
    errorBanner:       this.q<HTMLElement>('#errorBanner'),
    errorText:         this.q<HTMLElement>('#errorText'),
    errorDismiss:      this.q<HTMLButtonElement>('#errorDismiss'),
    lightbox:          this.q<HTMLElement>('#lightbox'),
    lightboxBackdrop:  this.q<HTMLElement>('#lightboxBackdrop'),
    lightboxCanvas:    this.q<HTMLCanvasElement>('#lightboxCanvas'),
    lightboxName:      this.q<HTMLElement>('#lightboxName'),
    lightboxDims:      this.q<HTMLElement>('#lightboxDims'),
    lightboxClose:     this.q<HTMLButtonElement>('#lightboxClose'),
  };

  init(): void {
    this.bindDragDrop();
    this.bindControls();
    this.bindLightbox();
  }

  // ── Query helper ───────────────────────────────────────────────────────
  private q<T extends HTMLElement>(selector: string): T {
    const el = document.querySelector<T>(selector);
    if (!el) throw new Error(`Element not found: ${selector}`);
    return el;
  }

  // ── Drag & drop / file selection ───────────────────────────────────────
  private bindDragDrop(): void {
    const { dropzone, fileInput, browseBtn } = this.els;

    browseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      fileInput.click();
    });

    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') fileInput.click();
    });

    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      const file = e.dataTransfer?.files[0];
      if (file) this.handleFile(file);
    });

    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) this.handleFile(file);
      fileInput.value = '';
    });
  }

  // ── Controls binding ───────────────────────────────────────────────────
  private bindControls(): void {
    const { els, state } = this;

    const bindSlider = (
      slider: HTMLInputElement,
      display: HTMLElement,
      key: keyof ProcessingOptions,
    ) => {
      slider.addEventListener('input', () => {
        const v = Number(slider.value);
        display.textContent = String(v);
        (state.options as unknown as Record<string, number>)[key] = v;
      });
    };

    bindSlider(els.toleranceSlider, els.toleranceValue, 'backgroundTolerance');
    bindSlider(els.mergePxSlider,   els.mergePxValue,   'mergeGap');
    bindSlider(els.paddingSlider,   els.paddingValue,   'padding');
    bindSlider(els.edgeTrimSlider,  els.edgeTrimValue,  'edgeTrim');

    // Min sprite size preset buttons (label = min side px, stored as side²)
    els.minSizeBtns.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.scale-btn');
      if (!btn?.dataset['minpx']) return;
      els.minSizeBtns.querySelectorAll('.scale-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const side = Number(btn.dataset['minpx']);
      state.options.minSpriteSize = side * side;
    });

    // Output scale dropdown
    els.scaleSelect.addEventListener('change', () => {
      state.options.exportScale = Number(els.scaleSelect.value);
    });

    els.reprocessBtn.addEventListener('click', () => this.processCurrentImage());
    els.newImageBtn.addEventListener('click', () => this.reset());
    els.exportBtn.addEventListener('click', () => this.handleExport());
    els.applyPrefixBtn.addEventListener('click', () => this.applyPrefix());
    els.errorDismiss.addEventListener('click', () => this.hideError());

    els.selectAllBtn.addEventListener('click', () => {
      this.state.sprites.forEach((s) => { s.selected = true; });
      this.syncSelectionUI();
    });
    els.selectNoneBtn.addEventListener('click', () => {
      this.state.sprites.forEach((s) => { s.selected = false; });
      this.syncSelectionUI();
    });
  }

  // ── File handling ──────────────────────────────────────────────────────
  private handleFile(file: File): void {
    if (!file.type.startsWith('image/')) {
      this.showError('Unsupported file type. Please drop a PNG, JPG, or WEBP image.');
      return;
    }

    this.state.sourceFilename = file.name.replace(/\.[^.]+$/, '');
    const url = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      URL.revokeObjectURL(url);
      this.state.originalImage = img;
      this.els.dropzone.hidden = true;
      this.els.controlsBar.hidden = false;
      this.processCurrentImage();
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      this.showError('Failed to load image. Please try a different file.');
    };

    img.src = url;
  }

  // ── Core processing pipeline ───────────────────────────────────────────
  private async processCurrentImage(): Promise<void> {
    const { originalImage, options } = this.state;
    if (!originalImage) return;

    this.hideError();
    this.els.processingOverlay.hidden = false;
    this.els.workspace.hidden = true;

    // Yield to let the browser paint the spinner
    await tick();

    try {
      // 1. Draw to offscreen canvas to get ImageData
      this.setStatus('Loading image…');
      const offscreen = document.createElement('canvas');
      offscreen.width  = originalImage.naturalWidth;
      offscreen.height = originalImage.naturalHeight;
      const octx = offscreen.getContext('2d')!;
      octx.drawImage(originalImage, 0, 0);
      const rawData = octx.getImageData(0, 0, offscreen.width, offscreen.height);

      this.els.imageDims.textContent =
        `${offscreen.width} × ${offscreen.height}`;

      // 2. Remove background
      this.setStatus('Removing background…');
      await tick();
      const cleaned = removeBackground(rawData, options.backgroundTolerance, options.edgeTrim);
      this.state.processedImageData = cleaned;

      // 3. Slice sprites
      this.setStatus('Detecting sprites…');
      await tick();
      const regions = sliceSprites(
        cleaned,
        options.minSpriteSize,
        options.mergeGap,
        options.padding,
      );

      // 4. Build SpriteData with auto names
      const isGrid = isUniformGrid(regions);
      const prefix = isGrid ? 'frame' : 'sprite';
      this.setStatus('Scaling sprites…');
      await tick();
      this.state.sprites = regions.map((region, i) => {
        const cropped = cropToCanvas(cleaned, region.x, region.y, region.width, region.height);
        const canvas  = options.exportScale === 1
          ? cropped
          : scaleNearest(cropped, options.exportScale);
        return {
          id: crypto.randomUUID(),
          name: `${prefix}_${String(i + 1).padStart(3, '0')}`,
          region,
          canvas,
          selected: true,
        };
      });

      // 5. Render
      this.renderPreview(offscreen, cleaned);
      this.renderSpriteGrid();

    } catch (err) {
      this.showError(`Processing failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.els.processingOverlay.hidden = true;
      this.els.workspace.hidden = false;
    }
  }

  // ── Preview canvas with bounding-box overlay ──────────────────────────
  private renderPreview(sourceCanvas: HTMLCanvasElement, cleaned: ImageData): void {
    const canvas = this.els.previewCanvas;

    // Fit preview to max 600px width
    const maxW = 600;
    const scale = sourceCanvas.width > maxW ? maxW / sourceCanvas.width : 1;
    canvas.width  = Math.round(sourceCanvas.width * scale);
    canvas.height = Math.round(sourceCanvas.height * scale);

    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;

    // Draw the processed (transparent bg) image
    const tmp = document.createElement('canvas');
    tmp.width = cleaned.width;
    tmp.height = cleaned.height;
    tmp.getContext('2d')!.putImageData(cleaned, 0, 0);
    ctx.drawImage(tmp, 0, 0, canvas.width, canvas.height);

    // Draw bounding boxes
    this.state.sprites.forEach(({ region }, i) => {
      const colour = BOX_COLOURS[i % BOX_COLOURS.length]!;
      ctx.strokeStyle = colour;
      ctx.lineWidth = Math.max(1, scale);
      ctx.strokeRect(
        region.x * scale,
        region.y * scale,
        region.width * scale,
        region.height * scale,
      );

      // Index label
      ctx.fillStyle = colour;
      ctx.font = `bold ${Math.round(10 * Math.max(1, scale))}px monospace`;
      ctx.fillText(
        String(i + 1),
        region.x * scale + 2,
        region.y * scale + Math.round(12 * Math.max(1, scale)),
      );
    });
  }

  // ── Sprite grid ───────────────────────────────────────────────────────
  private renderSpriteGrid(): void {
    const { spriteGrid, spriteCount, emptyHint } = this.els;
    spriteGrid.innerHTML = '';

    const count = this.state.sprites.length;
    spriteCount.textContent = String(count);
    emptyHint.hidden = count > 0;

    for (const sprite of this.state.sprites) {
      spriteGrid.appendChild(this.buildSpriteCard(sprite));
    }
    this.syncSelectionUI();
  }

  private buildSpriteCard(sprite: SpriteData): HTMLElement {
    const card = document.createElement('div');
    card.className = 'sprite-card';
    card.dataset['id'] = sprite.id;

    // Scale card preview based on original source region dimensions so the
    // grid stays consistent regardless of export scale.
    const cw = sprite.canvas.width;
    const ch = sprite.canvas.height;
    const sw = sprite.region.width;
    const sh = sprite.region.height;
    const MAX_DIM = 160;

    let displayW: number;
    let displayH: number;
    if (sw <= MAX_DIM && sh <= MAX_DIM) {
      // Integer upscale for small/pixel-art sprites, up to 32×
      const scaleX = Math.floor(MAX_DIM / Math.max(sw, 1));
      const scaleY = Math.floor(MAX_DIM / Math.max(sh, 1));
      const previewScale = Math.max(1, Math.min(scaleX, scaleY, 32));
      displayW = sw * previewScale;
      displayH = sh * previewScale;
    } else {
      // Downscale large sprites to fit within MAX_DIM box
      const ratio = Math.min(MAX_DIM / Math.max(sw, 1), MAX_DIM / Math.max(sh, 1));
      displayW = Math.round(sw * ratio);
      displayH = Math.round(sh * ratio);
    }

    const img = document.createElement('img');
    img.className = 'sprite-card__preview';
    img.style.width  = `${displayW}px`;
    img.style.height = `${displayH}px`;
    img.title = 'Click to view close-up';
    sprite.canvas.toBlob((blob) => {
      if (blob) img.src = URL.createObjectURL(blob);
    }, 'image/png');

    img.addEventListener('click', (e) => {
      e.stopPropagation();
      this.openLightbox(sprite);
    });

    // Name input
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'sprite-card__name';
    nameInput.value = sprite.name;
    nameInput.title = 'Click to rename';
    nameInput.maxLength = 60;
    nameInput.addEventListener('change', () => {
      sprite.name = sanitizeFilename(nameInput.value) || sprite.name;
      nameInput.value = sprite.name;
    });

    // Dimensions label — show source → output when scaled
    const dims = document.createElement('span');
    dims.className = 'sprite-card__dims';
    dims.textContent = (sw !== cw || sh !== ch)
      ? `${sw}×${sh} → ${cw}×${ch}`
      : `${cw}×${ch}`;

    // Delete button
    // Checkbox (top-left)
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'sprite-card__checkbox';
    cb.checked = sprite.selected;
    cb.title = 'Include in export';
    cb.addEventListener('change', (e) => {
      e.stopPropagation();
      sprite.selected = cb.checked;
      card.classList.toggle('selected', sprite.selected);
      card.classList.toggle('deselected', !sprite.selected);
      this.syncSelectionUI();
    });

    // Clicking the card body (not image/name/del/cb) toggles selection
    card.addEventListener('click', () => {
      sprite.selected = !sprite.selected;
      cb.checked = sprite.selected;
      card.classList.toggle('selected', sprite.selected);
      card.classList.toggle('deselected', !sprite.selected);
      this.syncSelectionUI();
    });

    const del = document.createElement('button');
    del.className = 'btn btn-danger sprite-card__del';
    del.title = 'Remove sprite';
    del.textContent = '✕';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      this.state.sprites = this.state.sprites.filter((s) => s.id !== sprite.id);
      card.remove();
      this.els.spriteCount.textContent = String(this.state.sprites.length);
      this.els.emptyHint.hidden = this.state.sprites.length > 0;
      this.syncSelectionUI();
      // Re-render preview to update boxes
      if (this.state.processedImageData) {
        const offscreen = document.createElement('canvas');
        offscreen.width  = this.state.processedImageData.width;
        offscreen.height = this.state.processedImageData.height;
        this.renderPreview(offscreen, this.state.processedImageData);
      }
    });

    card.appendChild(cb);
    card.appendChild(del);
    card.appendChild(img);
    card.appendChild(nameInput);
    card.appendChild(dims);
    return card;
  }

  // ── Lightbox ──────────────────────────────────────────────────────────
  private bindLightbox(): void {
    const { lightboxBackdrop, lightboxClose } = this.els;
    lightboxBackdrop.addEventListener('click', () => this.closeLightbox());
    lightboxClose.addEventListener('click', () => this.closeLightbox());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.closeLightbox();
    });
  }

  private openLightbox(sprite: SpriteData): void {
    const { lightbox, lightboxCanvas, lightboxName, lightboxDims } = this.els;

    // Use canvas dimensions (already export-scaled) for the lightbox
    const w = sprite.canvas.width;
    const h = sprite.canvas.height;

    // Determine the best render scale for the viewport
    const maxW = Math.floor(window.innerWidth * 0.86);
    const maxH = Math.floor(window.innerHeight * 0.78);

    let renderScale: number;
    if (w <= maxW && h <= maxH) {
      // Integer upscale for crisp pixel art, capped at 16×
      const sx = Math.floor(maxW / Math.max(w, 1));
      const sy = Math.floor(maxH / Math.max(h, 1));
      renderScale = Math.min(sx, sy, 16);
      renderScale = Math.max(1, renderScale);
    } else {
      // Fractional downscale to fit viewport
      renderScale = Math.min(maxW / Math.max(w, 1), maxH / Math.max(h, 1));
    }

    const outW = Math.round(w * renderScale);
    const outH = Math.round(h * renderScale);

    lightboxCanvas.width  = outW;
    lightboxCanvas.height = outH;
    const ctx = lightboxCanvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(sprite.canvas, 0, 0, outW, outH);

    lightboxName.textContent = sprite.name;
    const scaleLabel = renderScale >= 1
      ? `${renderScale}× view`
      : `${(renderScale * 100).toFixed(0)}% view`;
    const srcDims = (sprite.region.width !== w || sprite.region.height !== h)
      ? `${sprite.region.width}×${sprite.region.height} → `
      : '';
    lightboxDims.textContent = `${srcDims}${w}×${h}px  ·  ${scaleLabel}`;

    lightbox.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  private closeLightbox(): void {
    this.els.lightbox.hidden = true;
    document.body.style.overflow = '';
  }

  // ── Prefix apply ──────────────────────────────────────────────────────
  private applyPrefix(): void {
    const raw = this.els.prefixInput.value.trim();
    if (!raw) return;
    const prefix = sanitizeFilename(raw);
    this.state.sprites.forEach((sprite, i) => {
      sprite.name = `${prefix}_${String(i + 1).padStart(3, '0')}`;
    });
    // Refresh name inputs
    this.state.sprites.forEach((sprite) => {
      const card = this.els.spriteGrid.querySelector<HTMLInputElement>(
        `[data-id="${sprite.id}"] .sprite-card__name`,
      );
      if (card) card.value = sprite.name;
    });
  }

  // ── Selection helpers ─────────────────────────────────────────────────
  private syncSelectionUI(): void {
    const total    = this.state.sprites.length;
    const selected = this.state.sprites.filter((s) => s.selected).length;

    // Update label
    this.els.selectionLabel.textContent =
      selected === total ? `All ${total}` : `${selected} / ${total}`;

    // Update each card's visual state and checkbox
    for (const sprite of this.state.sprites) {
      const card = this.els.spriteGrid.querySelector<HTMLElement>(`[data-id="${sprite.id}"]`);
      if (!card) continue;
      card.classList.toggle('selected', sprite.selected);
      card.classList.toggle('deselected', !sprite.selected);
      const cb = card.querySelector<HTMLInputElement>('.sprite-card__checkbox');
      if (cb) cb.checked = sprite.selected;
    }

    // Update export button
    this.els.exportBtn.textContent = selected > 0
      ? `⬇ Export ZIP (${selected})`
      : '⬇ Export ZIP';
    if (selected === 0) {
      this.els.exportBtn.setAttribute('disabled', '');
    } else {
      this.els.exportBtn.removeAttribute('disabled');
    }
  }

  // ── Export ────────────────────────────────────────────────────────────
  private async handleExport(): Promise<void> {
    const toExport = this.state.sprites.filter((s) => s.selected);
    if (toExport.length === 0) return;

    this.els.exportBtn.textContent = '⏳ Exporting…';
    this.els.exportBtn.setAttribute('disabled', '');

    try {
      await exportSpritesAsZip(
        toExport,
        this.state.options.exportScale,
        this.state.sourceFilename,
      );
    } catch (err) {
      this.showError(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      const sel = this.state.sprites.filter((s) => s.selected).length;
      this.els.exportBtn.textContent = sel > 0 ? `⬇ Export ZIP (${sel})` : '⬇ Export ZIP';
      this.els.exportBtn.removeAttribute('disabled');
    }
  }

  // ── Misc helpers ──────────────────────────────────────────────────────
  private reset(): void {
    this.state.originalImage = null;
    this.state.processedImageData = null;
    this.state.sprites = [];
    this.els.dropzone.hidden = false;
    this.els.controlsBar.hidden = true;
    this.els.workspace.hidden = true;
    this.els.processingOverlay.hidden = true;
    this.els.spriteGrid.innerHTML = '';
    this.hideError();
  }

  private setStatus(msg: string): void {
    this.els.processingStatus.textContent = msg;
  }

  private showError(msg: string): void {
    this.els.errorText.textContent = msg;
    this.els.errorBanner.hidden = false;
  }

  private hideError(): void {
    this.els.errorBanner.hidden = true;
  }
}

// ── Utilities ─────────────────────────────────────────────────────────────
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function sanitizeFilename(name: string): string {
  return name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 60);
}
