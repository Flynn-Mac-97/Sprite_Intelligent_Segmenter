import type { SpriteData, ProcessingOptions, StyleReference } from './types.js';
import { removeBackground, sampleBackgroundColor } from './processors/bgRemover.js';
import { sliceSprites, isUniformGrid } from './processors/slicer.js';
import { cropToCanvas, resolveExportScale, scaleNearest } from './processors/scaler.js';
import { exportRegenerationContext, exportSpritesAsZip } from './exporter.js';

// ── Palette for bounding-box overlay colours ─────────────────────────────
const BOX_COLOURS = [
  '#5af0c0', '#a57dff', '#ff9f5a', '#5ab4ff',
  '#ff5a9f', '#d4ff5a', '#ff5a5a', '#5affb0',
];

const API_KEY_STORAGE_KEY = 'sprite-segmenter-openai-api-key';
const PROMPT_TEMPLATES_STORAGE_KEY = 'sprite-segmenter-prompt-templates-v1';

interface PromptTemplate {
  id: string;
  name: string;
  prompt: string;
}

// ── App state ─────────────────────────────────────────────────────────────
interface AppState {
  originalImage: HTMLImageElement | null;
  processedImageData: ImageData | null;
  sprites: SpriteData[];
  styleReferences: StyleReference[];
  focusedSpriteId: string | null;
  regeneration: Record<string, SpriteRegenerationState>;
  isRegenerating: boolean;
  previewBackground: 'checker' | 'white' | 'black';
  sourceFilename: string;
  options: ProcessingOptions;
}

interface SpriteRegenerationState {
  status: 'queued' | 'generating' | 'done' | 'error';
  message: string;
}

export class App {
  private promptTemplates: PromptTemplate[] = [];
  private regenerationAvailable = true;
  private state: AppState = {
    originalImage: null,
    processedImageData: null,
    sprites: [],
    styleReferences: [],
    focusedSpriteId: null,
    regeneration: {},
    isRegenerating: false,
    previewBackground: 'checker',
    sourceFilename: 'sprites',
    options: {
      backgroundTolerance: 35,
      minSpriteSize: 64,
      padding: 2,
      mergeGap: 4,
      exportScale: 1,
      edgeTrim: 1,
      innerStroke: 40,
      removeEnclosedBackground: true,
      squareCropMode: false,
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
    previewBackgroundSelect: this.q<HTMLSelectElement>('#previewBackgroundSelect'),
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
    innerStrokeSlider:  this.q<HTMLInputElement>('#innerStrokeSlider'),
    innerStrokeValue:   this.q<HTMLElement>('#innerStrokeValue'),
    squareCropToggle:   this.q<HTMLButtonElement>('#squareCropToggle'),
    enclosedBgToggle:   this.q<HTMLButtonElement>('#enclosedBgToggle'),
    minSizeBtns:       this.q<HTMLElement>('#minSizeBtns'),
    scaleSelect:       this.q<HTMLSelectElement>('#scaleSelect'),
    prefixInput:       this.q<HTMLInputElement>('#prefixInput'),
    applyPrefixBtn:    this.q<HTMLButtonElement>('#applyPrefixBtn'),
    styleRefBtn:       this.q<HTMLButtonElement>('#styleRefBtn'),
    styleRefInput:     this.q<HTMLInputElement>('#styleRefInput'),
    styleRefCount:     this.q<HTMLElement>('#styleRefCount'),
    styleRefStrip:     this.q<HTMLElement>('#styleRefStrip'),
    regenIntentSelect: this.q<HTMLSelectElement>('#regenIntentSelect'),
    regenPanel:        this.q<HTMLElement>('#regenPanel'),
    regenUnavailable:  this.q<HTMLElement>('#regenUnavailable'),
    regenCountSelect:  this.q<HTMLSelectElement>('#regenCountSelect'),
    customNotesInput:  this.q<HTMLInputElement>('#customNotesInput'),
    apiKeyInput:       this.q<HTMLInputElement>('#apiKeyInput'),
    saveApiKeyBtn:     this.q<HTMLButtonElement>('#saveApiKeyBtn'),
    apiKeyStatus:      this.q<HTMLElement>('#apiKeyStatus'),
    regenModelInput:   this.q<HTMLInputElement>('#regenModelInput'),
    regenSizeSelect:   this.q<HTMLSelectElement>('#regenSizeSelect'),
    regenQualitySelect:this.q<HTMLSelectElement>('#regenQualitySelect'),
    regenerateBtn:     this.q<HTMLButtonElement>('#regenerateBtn'),
    regenStatus:       this.q<HTMLElement>('#regenStatus'),
    copyPromptBtn:     this.q<HTMLButtonElement>('#copyPromptBtn'),
    downloadContextBtn:this.q<HTMLButtonElement>('#downloadContextBtn'),
    promptPreview:     this.q<HTMLTextAreaElement>('#promptPreview'),
    promptTemplateEditor: this.q<HTMLElement>('#promptTemplateEditor'),
    promptTemplateName: this.q<HTMLInputElement>('#promptTemplateName'),
    savePromptTemplateBtn: this.q<HTMLButtonElement>('#savePromptTemplateBtn'),
    deletePromptTemplateBtn: this.q<HTMLButtonElement>('#deletePromptTemplateBtn'),
    promptTemplateStatus: this.q<HTMLElement>('#promptTemplateStatus'),
    errorBanner:       this.q<HTMLElement>('#errorBanner'),
    errorText:         this.q<HTMLElement>('#errorText'),
    errorDismiss:      this.q<HTMLButtonElement>('#errorDismiss'),
    lightbox:          this.q<HTMLElement>('#lightbox'),
    lightboxBackdrop:  this.q<HTMLElement>('#lightboxBackdrop'),
    lightboxCanvas:    this.q<HTMLCanvasElement>('#lightboxCanvas'),
    lightboxBody:      this.q<HTMLElement>('#lightboxBody'),
    lightboxName:      this.q<HTMLElement>('#lightboxName'),
    lightboxDims:      this.q<HTMLElement>('#lightboxDims'),
    altPrevBtn:        this.q<HTMLButtonElement>('#altPrevBtn'),
    altLabel:          this.q<HTMLElement>('#altLabel'),
    altNextBtn:        this.q<HTMLButtonElement>('#altNextBtn'),
    importAltBtn:      this.q<HTMLButtonElement>('#importAltBtn'),
    importAltInput:    this.q<HTMLInputElement>('#importAltInput'),
    lightboxClose:     this.q<HTMLButtonElement>('#lightboxClose'),
  };

  init(): void {
    this.bindDragDrop();
    this.bindControls();
    this.bindLightbox();
    this.loadSavedApiKey();
    this.loadPromptTemplates();
    this.syncPreviewBackground();
    this.applyHostingCapabilities();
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
    bindSlider(els.edgeTrimSlider,   els.edgeTrimValue,   'edgeTrim');
    bindSlider(els.innerStrokeSlider, els.innerStrokeValue, 'innerStroke');

    // Square crop mode toggle
    els.squareCropToggle.addEventListener('click', () => {
      state.options.squareCropMode = !state.options.squareCropMode;
      els.squareCropToggle.classList.toggle('active', state.options.squareCropMode);
      els.squareCropToggle.setAttribute('aria-pressed', String(state.options.squareCropMode));
    });

    els.enclosedBgToggle.addEventListener('click', () => {
      state.options.removeEnclosedBackground = !state.options.removeEnclosedBackground;
      els.enclosedBgToggle.classList.toggle('active', state.options.removeEnclosedBackground);
      els.enclosedBgToggle.setAttribute('aria-pressed', String(state.options.removeEnclosedBackground));
    });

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
      state.options.exportScale = els.scaleSelect.value === 'auto'
        ? 'auto'
        : Number(els.scaleSelect.value);
      if (state.sprites.length > 0) this.renderSpriteGrid();
      const focused = this.getFocusedSprite();
      if (focused && !this.els.lightbox.hidden) this.openLightbox(focused);
    });

    els.previewBackgroundSelect.addEventListener('change', () => {
      const value = els.previewBackgroundSelect.value;
      state.previewBackground = value === 'white' || value === 'black' ? value : 'checker';
      this.syncPreviewBackground();
    });

    els.reprocessBtn.addEventListener('click', () => this.processCurrentImage());
    els.newImageBtn.addEventListener('click', () => this.reset());
    els.exportBtn.addEventListener('click', () => this.handleExport());
    els.applyPrefixBtn.addEventListener('click', () => this.applyPrefix());
    els.styleRefBtn.addEventListener('click', () => els.styleRefInput.click());
    els.styleRefInput.addEventListener('change', () => this.handleStyleReferenceFiles(els.styleRefInput.files));
    els.regenIntentSelect.addEventListener('change', () => this.handlePromptTemplateSelection());
    els.customNotesInput.addEventListener('input', () => this.updatePromptPreview());
    els.savePromptTemplateBtn.addEventListener('click', () => this.savePromptTemplate());
    els.deletePromptTemplateBtn.addEventListener('click', () => this.deletePromptTemplate());
    els.saveApiKeyBtn.addEventListener('click', () => this.saveApiKey());
    els.copyPromptBtn.addEventListener('click', () => this.copyCurrentPrompt());
    els.downloadContextBtn.addEventListener('click', () => this.downloadRegenerationContext());
    els.regenerateBtn.addEventListener('click', () => this.regenerateSelectedSprites());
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
      // In square-crop mode we still run the full user tolerance for accurate
      // region detection, but skip edge-trim and inner-stroke (not needed since
      // we composite from rawData, not from the cleaned image).
      this.setStatus('Removing background…');
      await tick();
      const cleaned = removeBackground(
        rawData,
        options.backgroundTolerance,
        options.squareCropMode ? 0 : options.edgeTrim,
        options.squareCropMode ? 0 : options.innerStroke,
        options.squareCropMode ? false : options.removeEnclosedBackground,
      );
      this.state.processedImageData = cleaned;

      // Sample the background colour (used by square-crop compositing)
      const bgColor = options.squareCropMode ? sampleBackgroundColor(rawData) : null;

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
        let canvas: HTMLCanvasElement;
        if (options.squareCropMode && bgColor) {
          // Expand bounding box to a square centred on the region (ideal coords,
          // may extend outside image bounds — handled by bg-fill padding below).
          const side = Math.max(region.width, region.height);
          const idealX = Math.round(region.x + region.width  / 2 - side / 2);
          const idealY = Math.round(region.y + region.height / 2 - side / 2);

          // Canvas filled with background colour — handles out-of-bounds areas
          const sqCanvas = document.createElement('canvas');
          sqCanvas.width  = side;
          sqCanvas.height = side;
          const sqCtx = sqCanvas.getContext('2d')!;
          sqCtx.fillStyle = `rgb(${bgColor.r},${bgColor.g},${bgColor.b})`;
          sqCtx.fillRect(0, 0, side, side);

          // Intersect the ideal square with the actual image bounds
          const srcLeft   = Math.max(0, idealX);
          const srcTop    = Math.max(0, idealY);
          const srcRight  = Math.min(rawData.width,  idealX + side);
          const srcBottom = Math.min(rawData.height, idealY + side);

          if (srcRight > srcLeft && srcBottom > srcTop) {
            const srcW = srcRight - srcLeft;
            const srcH = srcBottom - srcTop;
            const dstX = srcLeft - idealX;
            const dstY = srcTop  - idealY;

            // Take original colours from rawData (no BFS colour damage)
            const rawPatch = cropToCanvas(rawData, srcLeft, srcTop, srcW, srcH);

            // Use cleaned's alpha as a mask so neighbouring sprites are excluded
            const maskPatch = cropToCanvas(cleaned, srcLeft, srcTop, srcW, srcH);
            const rawPatchCtx = rawPatch.getContext('2d')!;
            rawPatchCtx.globalCompositeOperation = 'destination-in';
            rawPatchCtx.drawImage(maskPatch, 0, 0);

            sqCtx.imageSmoothingEnabled = false;
            sqCtx.drawImage(rawPatch, dstX, dstY);
          }

          canvas = sqCanvas;
        } else {
          canvas = cropToCanvas(cleaned, region.x, region.y, region.width, region.height);
        }
        const originalAlt = {
          id: crypto.randomUUID(),
          label: 'Original',
          kind: 'original' as const,
          canvas,
          createdAt: Date.now(),
        };
        return {
          id: crypto.randomUUID(),
          name: `${prefix}_${String(i + 1).padStart(3, '0')}`,
          region,
          canvas,
          alternatives: [originalAlt],
          activeAlternativeId: originalAlt.id,
          selected: true,
        };
      });

      this.state.focusedSpriteId = this.state.sprites[0]?.id ?? null;
      this.state.regeneration = {};

      // 5. Render
      this.renderPreview(offscreen, cleaned);
      this.renderSpriteGrid();
      this.updatePromptPreview();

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
    const activeCanvas = getActiveCanvas(sprite);
    const cw = activeCanvas.width;
    const ch = activeCanvas.height;
    const outputScale = resolveExportScale(activeCanvas, this.state.options.exportScale);
    const outputW = Math.max(1, Math.round(cw * outputScale));
    const outputH = Math.max(1, Math.round(ch * outputScale));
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
    const previewCanvas = outputScale === 1 ? activeCanvas : scaleNearest(activeCanvas, outputScale);
    previewCanvas.toBlob((blob) => {
      if (blob) img.src = URL.createObjectURL(blob);
    }, 'image/png');

    img.addEventListener('click', (e) => {
      e.stopPropagation();
      this.state.focusedSpriteId = sprite.id;
      this.updatePromptPreview();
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
    const autoLabel = this.state.options.exportScale === 'auto' ? ' auto' : '';
    dims.textContent = outputScale !== 1
      ? `${cw}×${ch} → ${outputW}×${outputH}${autoLabel}`
      : `${cw}×${ch}${autoLabel}`;

    const altMeta = document.createElement('span');
    altMeta.className = 'sprite-card__alt';
    altMeta.textContent = formatAlternativeLabel(sprite);

    const regenState = this.state.regeneration[sprite.id];
    const regenBadge = document.createElement('span');
    regenBadge.className = 'sprite-card__regen';
    regenBadge.hidden = !regenState;
    if (regenState) {
      regenBadge.dataset['status'] = regenState.status;
      regenBadge.textContent = regenState.message;
      card.classList.toggle('is-regenerating', regenState.status === 'queued' || regenState.status === 'generating');
    }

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
      this.state.focusedSpriteId = sprite.id;
      sprite.selected = !sprite.selected;
      cb.checked = sprite.selected;
      card.classList.toggle('selected', sprite.selected);
      card.classList.toggle('deselected', !sprite.selected);
      this.syncSelectionUI();
      this.updatePromptPreview();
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
    card.appendChild(regenBadge);
    card.appendChild(img);
    card.appendChild(nameInput);
    card.appendChild(dims);
    card.appendChild(altMeta);
    return card;
  }

  // ── Lightbox ──────────────────────────────────────────────────────────
  private bindLightbox(): void {
    const { lightboxBackdrop, lightboxClose } = this.els;
    lightboxBackdrop.addEventListener('click', () => this.closeLightbox());
    lightboxClose.addEventListener('click', () => this.closeLightbox());
    this.els.altPrevBtn.addEventListener('click', () => this.stepAlternative(-1));
    this.els.altNextBtn.addEventListener('click', () => this.stepAlternative(1));
    this.els.importAltBtn.addEventListener('click', () => this.els.importAltInput.click());
    this.els.importAltInput.addEventListener('change', () => this.importAlternativeFile());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.closeLightbox();
    });
  }

  private openLightbox(sprite: SpriteData): void {
    const { lightbox, lightboxCanvas, lightboxName, lightboxDims } = this.els;
    this.state.focusedSpriteId = sprite.id;
    this.updatePromptPreview();
    const activeCanvas = getActiveCanvas(sprite);
    const exportScale = resolveExportScale(activeCanvas, this.state.options.exportScale);
    const exportCanvas = exportScale === 1 ? activeCanvas : scaleNearest(activeCanvas, exportScale);

    // Preview the exact canvas dimensions and pixels that export will use.
    const w = exportCanvas.width;
    const h = exportCanvas.height;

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
    ctx.drawImage(exportCanvas, 0, 0, outW, outH);

    lightboxName.textContent = sprite.name;
    const scaleLabel = renderScale >= 1
      ? `${renderScale}× view`
      : `${(renderScale * 100).toFixed(0)}% view`;
    const srcDims = (activeCanvas.width !== w || activeCanvas.height !== h)
      ? `${activeCanvas.width}×${activeCanvas.height} → `
      : '';
    lightboxDims.textContent = `${srcDims}${w}×${h}px  ·  ${scaleLabel}`;
    this.els.altLabel.textContent = formatAlternativeLabel(sprite);
    const hasManyAlternatives = sprite.alternatives.length > 1;
    this.els.altPrevBtn.disabled = !hasManyAlternatives;
    this.els.altNextBtn.disabled = !hasManyAlternatives;

    lightbox.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  private applyHostingCapabilities(): void {
    const isGitHubPages = window.location.hostname === 'github.io'
      || window.location.hostname.endsWith('.github.io');
    if (!isGitHubPages) return;

    this.regenerationAvailable = false;
    const explanation = 'Image regeneration requires a server function and is disabled on GitHub Pages.';
    this.els.regenPanel.classList.add('regen-panel--disabled');
    this.els.regenPanel.setAttribute('aria-disabled', 'true');
    this.els.regenPanel.title = explanation;
    this.els.regenUnavailable.hidden = false;
    this.els.regenPanel.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement | HTMLTextAreaElement>(
      'input, select, button, textarea',
    ).forEach((control) => {
      control.disabled = true;
      control.title = explanation;
    });
  }

  private syncPreviewBackground(): void {
    const value = this.state.previewBackground;
    this.els.workspace.dataset['previewBg'] = value;
    this.els.lightboxBody.dataset['previewBg'] = value;
  }

  private closeLightbox(): void {
    this.els.lightbox.hidden = true;
    document.body.style.overflow = '';
  }

  // ── Prefix apply ──────────────────────────────────────────────────────
  private async handleStyleReferenceFiles(files: FileList | null): Promise<void> {
    if (!files?.length) return;

    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) continue;
        const image = await loadImageFile(file);
        this.state.styleReferences.push({
          id: crypto.randomUUID(),
          name: sanitizeFilename(file.name.replace(/\.[^.]+$/, '')) || 'style_ref',
          image,
        });
      }
      this.els.styleRefInput.value = '';
      this.syncStyleReferenceUI();
      this.updatePromptPreview();
    } catch (err) {
      this.showError(`Style reference failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async importAlternativeFile(): Promise<void> {
    const sprite = this.getFocusedSprite();
    const file = this.els.importAltInput.files?.[0];
    if (!sprite || !file) return;

    try {
      if (!file.type.startsWith('image/')) {
        this.showError('Unsupported alternative type. Please import a PNG, JPG, or WEBP image.');
        return;
      }

      const image = await loadImageFile(file);
      const canvas = imageToCanvas(image);
      const alt = {
        id: crypto.randomUUID(),
        label: `Imported ${sprite.alternatives.length}`,
        kind: 'imported' as const,
        canvas,
        createdAt: Date.now(),
      };

      sprite.alternatives.push(alt);
      sprite.activeAlternativeId = alt.id;
      this.els.importAltInput.value = '';
      this.renderSpriteGrid();
      this.openLightbox(sprite);
    } catch (err) {
      this.showError(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private stepAlternative(direction: number): void {
    const sprite = this.getFocusedSprite();
    if (!sprite || sprite.alternatives.length < 2) return;

    const current = Math.max(0, sprite.alternatives.findIndex((alt) => alt.id === sprite.activeAlternativeId));
    const next = (current + direction + sprite.alternatives.length) % sprite.alternatives.length;
    sprite.activeAlternativeId = sprite.alternatives[next]!.id;
    this.renderSpriteGrid();
    this.openLightbox(sprite);
  }

  private getFocusedSprite(): SpriteData | null {
    return this.state.sprites.find((sprite) => sprite.id === this.state.focusedSpriteId)
      ?? this.state.sprites[0]
      ?? null;
  }

  private syncStyleReferenceUI(): void {
    const count = this.state.styleReferences.length;
    this.els.styleRefCount.textContent = count === 1 ? '1 ref' : `${count} refs`;
    this.els.styleRefStrip.hidden = count === 0;
    this.els.styleRefStrip.innerHTML = '';

    for (const ref of this.state.styleReferences) {
      this.els.styleRefStrip.appendChild(this.buildStyleReferenceCard(ref));
    }
  }

  private buildStyleReferenceCard(ref: StyleReference): HTMLElement {
    const card = document.createElement('div');
    card.className = 'style-ref-card';

    const img = document.createElement('img');
    img.className = 'style-ref-card__img';
    img.alt = ref.name;
    img.title = ref.name;
    img.src = imageToCanvas(ref.image).toDataURL('image/png');

    const label = document.createElement('span');
    label.className = 'style-ref-card__label';
    label.textContent = ref.name;

    const remove = document.createElement('button');
    remove.className = 'btn btn-danger style-ref-card__remove';
    remove.type = 'button';
    remove.title = 'Remove style reference';
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      this.state.styleReferences = this.state.styleReferences.filter((item) => item.id !== ref.id);
      this.syncStyleReferenceUI();
      this.updatePromptPreview();
    });

    card.appendChild(img);
    card.appendChild(label);
    card.appendChild(remove);
    return card;
  }

  private loadPromptTemplates(): void {
    try {
      const parsed = JSON.parse(localStorage.getItem(PROMPT_TEMPLATES_STORAGE_KEY) ?? '[]');
      if (Array.isArray(parsed)) {
        this.promptTemplates = parsed.filter((item): item is PromptTemplate =>
          typeof item?.id === 'string'
          && typeof item?.name === 'string'
          && typeof item?.prompt === 'string',
        );
      }
    } catch {
      this.promptTemplates = [];
    }
    this.syncPromptTemplateOptions();
  }

  private syncPromptTemplateOptions(selectedValue?: string): void {
    const select = this.els.regenIntentSelect;
    select.querySelectorAll('option[data-saved-template]').forEach((option) => option.remove());
    const customOption = select.querySelector<HTMLOptionElement>('option[value="custom"]');
    for (const template of this.promptTemplates) {
      const option = document.createElement('option');
      option.value = `saved:${template.id}`;
      option.textContent = template.name;
      option.dataset['savedTemplate'] = 'true';
      select.insertBefore(option, customOption);
    }
    if (selectedValue && select.querySelector(`option[value="${CSS.escape(selectedValue)}"]`)) {
      select.value = selectedValue;
    }
  }

  private handlePromptTemplateSelection(): void {
    const value = this.els.regenIntentSelect.value;
    const isCustom = value === 'custom' || value.startsWith('saved:');
    this.els.promptTemplateEditor.hidden = !isCustom;
    this.els.promptPreview.readOnly = !isCustom;
    this.els.deletePromptTemplateBtn.hidden = !value.startsWith('saved:');
    this.els.promptTemplateStatus.textContent = '';

    if (value === 'custom') {
      this.els.promptTemplateName.value = '';
      if (!this.els.promptPreview.value.trim()) {
        this.els.promptPreview.value = 'Describe the exact pixel-art regeneration you want.';
      }
      this.els.promptPreview.focus();
      return;
    }

    if (value.startsWith('saved:')) {
      const template = this.promptTemplates.find((item) => `saved:${item.id}` === value);
      if (template) {
        this.els.promptTemplateName.value = template.name;
        this.els.promptPreview.value = template.prompt;
      }
      return;
    }

    this.els.promptTemplateName.value = '';
    this.updatePromptPreview();
  }

  private savePromptTemplate(): void {
    const name = this.els.promptTemplateName.value.trim();
    const prompt = this.els.promptPreview.value.trim();
    if (!name || !prompt) {
      this.els.promptTemplateStatus.textContent = 'Name and prompt required';
      return;
    }

    const selected = this.els.regenIntentSelect.value;
    let template = selected.startsWith('saved:')
      ? this.promptTemplates.find((item) => `saved:${item.id}` === selected)
      : undefined;
    if (template) {
      template.name = name;
      template.prompt = prompt;
    } else {
      template = { id: crypto.randomUUID(), name, prompt };
      this.promptTemplates.push(template);
    }

    localStorage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify(this.promptTemplates));
    const value = `saved:${template.id}`;
    this.syncPromptTemplateOptions(value);
    this.els.deletePromptTemplateBtn.hidden = false;
    this.els.promptTemplateStatus.textContent = 'Saved';
  }

  private deletePromptTemplate(): void {
    const selected = this.els.regenIntentSelect.value;
    if (!selected.startsWith('saved:')) return;
    const id = selected.slice('saved:'.length);
    this.promptTemplates = this.promptTemplates.filter((item) => item.id !== id);
    localStorage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify(this.promptTemplates));
    this.syncPromptTemplateOptions();
    this.els.regenIntentSelect.value = 'enhance';
    this.handlePromptTemplateSelection();
  }

  private updatePromptPreview(): void {
    const selection = this.els.regenIntentSelect.value;
    if (selection === 'custom' || selection.startsWith('saved:')) return;
    this.els.promptPreview.value = this.buildRegenerationPrompt(this.getFocusedSprite());
  }

  private buildRegenerationPrompt(sprite: SpriteData | null): string {
    const intent = this.els.regenIntentSelect.value;
    const notes = this.els.customNotesInput.value.trim();
    if (intent === 'custom' || intent.startsWith('saved:')) {
      const customPrompt = this.els.promptPreview.value.trim();
      return [customPrompt, notes ? `Additional notes: ${notes}` : ''].filter(Boolean).join('\n\n');
    }
    const active = sprite ? getActiveCanvas(sprite) : null;
    const dimensions = active ? `${active.width}x${active.height}px` : 'the provided source size';

    const intentLine =
      intent === 'variant'
        ? 'Create a refined pixel-art variant of the provided sprite while keeping it clearly recognizable as the same asset.'
        : intent === 'polish'
          ? 'Create a more polished, production-ready pixel-art version of the provided sprite.'
          : 'Create a faithful enhanced pixel-art version of the provided sprite.';

    const creativityLine =
      intent === 'variant'
        ? 'Small improvements to proportions and detailing are acceptable, but the subject, silhouette, orientation, and main design must remain consistent.'
        : 'Stay very close to the original silhouette, proportions, pose, orientation, readable identity, and main design.';

    return [
      intentLine,
      '',
      `Use the sprite image as the primary source. Target output may be higher resolution than ${dimensions}, but it must preserve the same pixel-art visual language so it can be downscaled later with nearest-neighbor sampling.`,
      '',
      'Match the provided style references when present: pixel density, outline treatment, color ramps, palette discipline, contrast, shading style, edge treatment, cluster cleanliness, and level of detail.',
      '',
      'Improve clarity and craftsmanship without changing what the sprite is: cleaner pixel clusters, stronger readable shape language, more intentional highlights and shadows, better material separation, and fewer noisy or accidental pixels.',
      '',
      creativityLine,
      '',
      'Return the sprite with real alpha transparency. Do not draw or bake in a checkerboard, preview grid, white/gray matte, solid background, scene background, UI, text, unrelated objects, cast shadows outside the sprite, new camera angles, or non-pixel-art painterly rendering. Keep the output as a single isolated game sprite suitable for a sprite sheet preprocessing pass.',
      notes ? `\nAdditional notes: ${notes}` : '',
    ].filter(Boolean).join('\n');
  }

  private async copyCurrentPrompt(): Promise<void> {
    const prompt = this.els.promptPreview.value;
    try {
      await navigator.clipboard.writeText(prompt);
      this.els.copyPromptBtn.textContent = 'Copied';
      window.setTimeout(() => { this.els.copyPromptBtn.textContent = 'Copy prompt'; }, 1200);
    } catch {
      this.els.promptPreview.focus();
      this.els.promptPreview.select();
      this.showError('Clipboard access was blocked. The prompt text is selected for manual copy.');
    }
  }

  private async downloadRegenerationContext(): Promise<void> {
    const sprite = this.getFocusedSprite();
    if (!sprite) {
      this.showError('No sprite is selected for context export.');
      return;
    }

    try {
      await exportRegenerationContext(sprite, this.els.promptPreview.value, this.state.styleReferences);
    } catch (err) {
      this.showError(`Context export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async regenerateSelectedSprites(): Promise<void> {
    if (!this.regenerationAvailable) return;
    const selected = this.state.sprites.filter((sprite) => sprite.selected);
    const focused = this.getFocusedSprite();
    const targets = selected.length > 0 ? selected : focused ? [focused] : [];
    if (targets.length === 0) {
      this.showError('Select at least one detected sprite before generating alternatives.');
      return;
    }

    this.hideError();
    this.state.isRegenerating = true;
    this.els.regenerateBtn.setAttribute('disabled', '');
    this.els.regenerateBtn.textContent = 'Generating...';
    this.els.regenStatus.textContent = `Queued ${targets.length}`;

    for (const sprite of targets) {
      this.setSpriteRegeneration(sprite.id, 'queued', 'Queued');
    }

    let succeeded = 0;
    const failures: string[] = [];

    try {
      for (let i = 0; i < targets.length; i++) {
        const sprite = targets[i]!;
        this.state.focusedSpriteId = sprite.id;
        this.updatePromptPreview();
        this.setSpriteRegeneration(sprite.id, 'generating', 'Generating...');
        this.els.regenStatus.textContent = `${i + 1} / ${targets.length}`;

        try {
          const images = await this.requestGeneratedImages(sprite);
          if (images.length === 0) throw new Error('The regeneration server returned no images.');

          for (const image of images) {
            const loaded = await loadImageDataUrl(String(image.dataUrl));
            const canvas = cleanGeneratedCanvas(imageToCanvas(loaded));
            sprite.alternatives.push({
              id: crypto.randomUUID(),
              label: `Generated ${sprite.alternatives.length}`,
              kind: 'generated',
              canvas,
              createdAt: Date.now(),
            });
          }

          sprite.activeAlternativeId = sprite.alternatives[sprite.alternatives.length - 1]!.id;
          succeeded++;
          this.setSpriteRegeneration(sprite.id, 'done', `Added ${images.length}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          failures.push(`${sprite.name}: ${message}`);
          this.setSpriteRegeneration(sprite.id, 'error', 'Failed');
        }
      }

      this.renderSpriteGrid();
      if (targets.length === 1) this.openLightbox(targets[0]!);
      this.els.regenStatus.textContent = failures.length > 0
        ? `${succeeded} added, ${failures.length} failed`
        : `Added ${succeeded}`;
      if (failures.length > 0) {
        this.showError(`Regeneration finished with ${failures.length} failure(s): ${failures.join(' | ')}`);
      }
    } finally {
      this.state.isRegenerating = false;
      this.els.regenerateBtn.textContent = 'Generate selected';
      this.els.regenerateBtn.removeAttribute('disabled');
      this.syncSelectionUI();
      window.setTimeout(() => {
        this.els.regenStatus.textContent = '';
        for (const sprite of targets) {
          if (this.state.regeneration[sprite.id]?.status === 'done') {
            delete this.state.regeneration[sprite.id];
            this.updateSpriteRegenerationUI(sprite.id);
          }
        }
      }, 2400);
    }
  }

  private async requestGeneratedImages(sprite: SpriteData): Promise<{ dataUrl: string }[]> {
    const payload = {
      prompt: this.buildRegenerationPrompt(sprite),
      apiKey: this.els.apiKeyInput.value.trim(),
      model: this.els.regenModelInput.value.trim() || 'gpt-image-2',
      size: this.els.regenSizeSelect.value,
      quality: this.els.regenQualitySelect.value,
      background: 'transparent',
      count: Number(this.els.regenCountSelect.value),
      sprite: {
        name: sprite.name,
        dataUrl: getActiveCanvas(sprite).toDataURL('image/png'),
      },
      styleReferences: this.state.styleReferences.map((ref) => ({
        name: ref.name,
        dataUrl: imageToCanvas(ref.image).toDataURL('image/png'),
      })),
    };

    const response = await fetch('/api/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(json?.error ?? `Regeneration failed with ${response.status}`);
    }

    return Array.isArray(json?.images) ? json.images : [];
  }

  private setSpriteRegeneration(
    spriteId: string,
    status: SpriteRegenerationState['status'],
    message: string,
  ): void {
    this.state.regeneration[spriteId] = { status, message };
    this.updateSpriteRegenerationUI(spriteId);
  }

  private updateSpriteRegenerationUI(spriteId: string): void {
    const card = this.els.spriteGrid.querySelector<HTMLElement>(`[data-id="${spriteId}"]`);
    if (!card) return;

    const state = this.state.regeneration[spriteId];
    const badge = card.querySelector<HTMLElement>('.sprite-card__regen');
    card.classList.toggle('is-regenerating', state?.status === 'queued' || state?.status === 'generating');
    if (!badge) return;

    badge.hidden = !state;
    if (!state) {
      badge.textContent = '';
      delete badge.dataset['status'];
      return;
    }

    badge.dataset['status'] = state.status;
    badge.textContent = state.message;
  }

  private loadSavedApiKey(): void {
    const saved = localStorage.getItem(API_KEY_STORAGE_KEY) ?? '';
    this.els.apiKeyInput.value = saved;
    this.els.apiKeyStatus.textContent = saved ? 'Saved' : '';
  }

  private saveApiKey(): void {
    const key = this.els.apiKeyInput.value.trim();
    if (!key) {
      localStorage.removeItem(API_KEY_STORAGE_KEY);
      this.els.apiKeyStatus.textContent = 'Cleared';
      window.setTimeout(() => { this.els.apiKeyStatus.textContent = ''; }, 1200);
      return;
    }

    localStorage.setItem(API_KEY_STORAGE_KEY, key);
    this.els.apiKeyInput.value = key;
    this.els.apiKeyStatus.textContent = 'Saved';
  }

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

    if (!this.state.isRegenerating && this.regenerationAvailable) {
      this.els.regenerateBtn.textContent = selected > 0
        ? `Generate selected (${selected})`
        : 'Generate focused';
      if (total === 0) {
        this.els.regenerateBtn.setAttribute('disabled', '');
      } else {
        this.els.regenerateBtn.removeAttribute('disabled');
      }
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
    this.state.focusedSpriteId = null;
    this.els.dropzone.hidden = false;
    this.els.controlsBar.hidden = true;
    this.els.workspace.hidden = true;
    this.els.processingOverlay.hidden = true;
    this.els.spriteGrid.innerHTML = '';
    this.state.regeneration = {};
    this.state.isRegenerating = false;
    this.updatePromptPreview();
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

function getActiveCanvas(sprite: SpriteData): HTMLCanvasElement {
  return sprite.alternatives.find((alt) => alt.id === sprite.activeAlternativeId)?.canvas
    ?? sprite.canvas;
}

function formatAlternativeLabel(sprite: SpriteData): string {
  const index = Math.max(0, sprite.alternatives.findIndex((alt) => alt.id === sprite.activeAlternativeId));
  const alt = sprite.alternatives[index];
  if (!alt) return 'Original';
  return `${alt.label} ${index + 1}/${sprite.alternatives.length}`;
}

function loadImageFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Failed to load ${file.name}`));
    };
    img.src = url;
  });
}

function loadImageDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load generated image.'));
    img.src = dataUrl;
  });
}

function imageToCanvas(image: HTMLImageElement): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image, 0, 0);
  return canvas;
}

function cleanGeneratedCanvas(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const ctx = canvas.getContext('2d')!;
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const transparentRatio = countTransparentPixels(imageData) / Math.max(1, canvas.width * canvas.height);
  if (transparentRatio > 0.1) return canvas;

  const cleaned = removeEdgePaletteBackground(imageData, 46);
  const cleanedCanvas = document.createElement('canvas');
  cleanedCanvas.width = canvas.width;
  cleanedCanvas.height = canvas.height;
  cleanedCanvas.getContext('2d')!.putImageData(cleaned, 0, 0);

  return trimTransparentEdges(cleanedCanvas);
}

function removeEdgePaletteBackground(imageData: ImageData, tolerance: number): ImageData {
  const { data, width, height } = imageData;
  const output = new Uint8ClampedArray(data);
  const palette = buildEdgePalette(imageData, 8);
  if (palette.length === 0) return imageData;

  const pixelCount = width * height;
  const visited = new Uint8Array(pixelCount);
  const queue = new Int32Array(pixelCount);
  let head = 0;
  let tail = 0;
  const tolSq = tolerance * tolerance;

  const enqueue = (idx: number) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    queue[tail++] = idx;
  };

  for (let x = 0; x < width; x++) {
    enqueue(x);
    enqueue((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    enqueue(y * width);
    enqueue(y * width + width - 1);
  }

  while (head < tail) {
    const idx = queue[head++]!;
    const i4 = idx * 4;
    if ((output[i4 + 3] ?? 0) === 0) continue;
    if (!isNearPalette(output[i4] ?? 0, output[i4 + 1] ?? 0, output[i4 + 2] ?? 0, palette, tolSq)) {
      continue;
    }

    output[i4 + 3] = 0;
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(idx - 1);
    if (x < width - 1) enqueue(idx + 1);
    if (y > 0) enqueue(idx - width);
    if (y < height - 1) enqueue(idx + width);
  }

  return removeBackground(new ImageData(output, width, height), 42, 1, 0);
}

function buildEdgePalette(imageData: ImageData, maxColors: number): [number, number, number][] {
  const { data, width, height } = imageData;
  const counts = new Map<string, { r: number; g: number; b: number; count: number }>();
  const add = (x: number, y: number) => {
    const i4 = (y * width + x) * 4;
    if ((data[i4 + 3] ?? 0) < 180) return;
    const r = data[i4] ?? 0;
    const g = data[i4 + 1] ?? 0;
    const b = data[i4 + 2] ?? 0;
    const key = `${Math.round(r / 16)},${Math.round(g / 16)},${Math.round(b / 16)}`;
    const existing = counts.get(key);
    if (existing) {
      existing.r += r;
      existing.g += g;
      existing.b += b;
      existing.count++;
    } else {
      counts.set(key, { r, g, b, count: 1 });
    }
  };

  const edgeDepth = Math.max(1, Math.min(10, Math.floor(Math.min(width, height) / 24)));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x >= edgeDepth && x < width - edgeDepth && y >= edgeDepth && y < height - edgeDepth) continue;
      add(x, y);
    }
  }

  return [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, maxColors)
    .map((item) => [
      Math.round(item.r / item.count),
      Math.round(item.g / item.count),
      Math.round(item.b / item.count),
    ]);
}

function isNearPalette(
  r: number,
  g: number,
  b: number,
  palette: [number, number, number][],
  tolSq: number,
): boolean {
  return palette.some(([pr, pg, pb]) => {
    const dr = r - pr;
    const dg = g - pg;
    const db = b - pb;
    return dr * dr + dg * dg + db * db <= tolSq;
  });
}

function countTransparentPixels(imageData: ImageData): number {
  let count = 0;
  for (let i = 3; i < imageData.data.length; i += 4) {
    if ((imageData.data[i] ?? 255) < 128) count++;
  }
  return count;
}

function trimTransparentEdges(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const ctx = canvas.getContext('2d')!;
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = imageData;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((data[(y * width + x) * 4 + 3] ?? 0) < 10) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (maxX < minX || maxY < minY) return canvas;

  const padding = 2;
  minX = Math.max(0, minX - padding);
  minY = Math.max(0, minY - padding);
  maxX = Math.min(width - 1, maxX + padding);
  maxY = Math.min(height - 1, maxY + padding);

  const trimmed = document.createElement('canvas');
  trimmed.width = maxX - minX + 1;
  trimmed.height = maxY - minY + 1;
  trimmed.getContext('2d')!.drawImage(
    canvas,
    minX,
    minY,
    trimmed.width,
    trimmed.height,
    0,
    0,
    trimmed.width,
    trimmed.height,
  );
  return trimmed;
}

function sanitizeFilename(name: string): string {
  return name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 60);
}
