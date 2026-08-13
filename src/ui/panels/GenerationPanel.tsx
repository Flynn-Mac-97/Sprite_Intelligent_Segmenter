/**
 * Generation panel — prompt preview, intent presets and style references,
 * carried over from the legacy markup.
 *
 * What is deliberately gone: the API-key field. The hosted metered service
 * holds the credential (TARGET.md outcome 3), so the browser has nothing to
 * store and nothing to leak. Availability comes from
 * `generationClient.probeCapability` — a stated server condition, never a
 * hostname check — and when it is unmet the panel says so in place instead of
 * failing at click time.
 */
import { useRef, useState } from 'react';
import type { SpriteData } from '../../core/contracts';
import type { GenerationCapability } from '../../core/generationClient';
import { fileToDataUrl } from '../generate';
import { Button } from '../primitives/Button';
import { SelectField, TextField } from '../primitives/Fields';
import { activeAlternative } from '../sprites';

export type GenerationIntent = 'enhance' | 'polish' | 'variant' | 'custom';

export interface GenerationRequestDraft {
  prompt: string;
  count: number;
  styleReferences: { dataUrl: string; name: string }[];
}

export interface GenerationPanelProps {
  sprite: SpriteData | null;
  selectedCount: number;
  availability: GenerationCapability;
  busy?: boolean;
  onGenerate: (request: GenerationRequestDraft) => void;
}

interface StyleRef {
  id: string;
  name: string;
  dataUrl: string;
}

export function GenerationPanel({
  sprite,
  selectedCount,
  availability,
  busy = false,
  onGenerate,
}: GenerationPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [intent, setIntent] = useState<GenerationIntent>('enhance');
  const [notes, setNotes] = useState('');
  const [count, setCount] = useState(1);
  const [customPrompt, setCustomPrompt] = useState('');
  const [styleRefs, setStyleRefs] = useState<StyleRef[]>([]);
  const [copied, setCopied] = useState(false);

  const prompt =
    intent === 'custom'
      ? [customPrompt.trim(), notes.trim() ? `Additional notes: ${notes.trim()}` : '']
          .filter(Boolean)
          .join('\n\n')
      : buildPrompt(intent, notes, sprite);

  const blockedReason = !availability.available
    ? (availability.reason ?? 'Generation is unavailable right now')
    : busy
      ? 'A generation run is in flight'
      : selectedCount === 0
        ? 'Select at least one sprite to generate from'
        : undefined;

  async function addRefs(list: FileList | null): Promise<void> {
    if (!list) return;
    const next = await Promise.all(
      Array.from(list).map(async (file) => ({
        id: crypto.randomUUID(),
        name: file.name,
        dataUrl: await fileToDataUrl(file),
      })),
    );
    setStyleRefs((current) => [...current, ...next]);
  }

  async function copyPrompt(): Promise<void> {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section
      className="panel generation"
      aria-labelledby="generation-title"
      data-blocked={blockedReason ? 'true' : undefined}
    >
      <div className="panel__head">
        <h2 className="panel__title" id="generation-title">
          Generation
        </h2>
        <span className="panel__meta">
          {availability.available
            ? `${availability.plan ?? 'Metered'}${availability.balance === undefined ? '' : ` · ${availability.balance} left`}`
            : 'Non-destructive — results arrive as alternatives'}
        </span>
      </div>

      {blockedReason ? (
        <p className="notice notice--warn" role="status">
          <span aria-hidden="true">⚠</span> {blockedReason}
        </p>
      ) : null}

      <div className="generation__grid">
        <SelectField
          id="gen-intent"
          label="Intent"
          value={intent}
          valueLabel={INTENT_LABEL[intent]}
          disabledReason={blockedReason}
          onChange={(value) => setIntent(value as GenerationIntent)}
        >
          <option value="enhance">Enhance faithfully</option>
          <option value="polish">Polish strongly</option>
          <option value="variant">Regenerate variant</option>
          <option value="custom">Custom prompt</option>
        </SelectField>

        <SelectField
          id="gen-count"
          label="Alternatives per sprite"
          value={String(count)}
          valueLabel={`${count}`}
          disabledReason={blockedReason}
          onChange={(value) => setCount(Number(value))}
        >
          {[1, 2, 3, 4].map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </SelectField>

        <TextField
          id="gen-notes"
          label="Notes"
          value={notes}
          maxLength={180}
          placeholder="Optional style or constraint notes"
          disabledReason={blockedReason}
          onChange={setNotes}
        />
      </div>

      <div className="generation__refs">
        <div className="generation__refs-head">
          <span className="field__label">Style references</span>
          <span className="field__value">{styleRefs.length} loaded</span>
          <Button
            size="sm"
            disabledReason={blockedReason}
            onClick={() => fileInputRef.current?.click()}
          >
            + Add images
          </Button>
          <input
            ref={fileInputRef}
            className="visually-hidden"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            tabIndex={-1}
            onChange={(event) => {
              void addRefs(event.currentTarget.files);
              event.currentTarget.value = '';
            }}
          />
        </div>
        {styleRefs.length > 0 ? (
          <ul className="ref-strip">
            {styleRefs.map((ref) => (
              <li key={ref.id} className="ref-card">
                <img className="ref-card__img preview-surface" src={ref.dataUrl} alt="" />
                <span className="ref-card__label" title={ref.name}>
                  {ref.name}
                </span>
                <Button
                  size="sm"
                  variant="danger"
                  className="ref-card__remove"
                  aria-label={`Remove style reference ${ref.name}`}
                  onClick={() => setStyleRefs((current) => current.filter((item) => item.id !== ref.id))}
                >
                  ✕
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="generation__prompt">
        <div className="field__head">
          <label className="field__label" htmlFor="gen-prompt">
            Prompt preview
          </label>
          <span className="field__value">
            {intent === 'custom' ? 'Editable' : 'From intent'} · {prompt.length} chars
          </span>
        </div>
        <textarea
          id="gen-prompt"
          className="prompt"
          rows={6}
          readOnly={intent !== 'custom'}
          value={intent === 'custom' ? customPrompt : prompt}
          onChange={(event) => setCustomPrompt(event.currentTarget.value)}
        />
      </div>

      <div className="generation__actions">
        <Button size="sm" onClick={() => void copyPrompt()}>
          {copied ? '✓ Copied' : 'Copy prompt'}
        </Button>
        <Button
          disabledReason={blockedReason}
          onClick={() =>
            onGenerate({
              prompt,
              count,
              styleReferences: styleRefs.map((ref) => ({ dataUrl: ref.dataUrl, name: ref.name })),
            })
          }
        >
          {busy ? 'Generating…' : `Generate for ${selectedCount} selected`}
        </Button>
      </div>
    </section>
  );
}

const INTENT_LABEL: Record<GenerationIntent, string> = {
  enhance: 'Enhance faithfully',
  polish: 'Polish strongly',
  variant: 'Regenerate variant',
  custom: 'Custom prompt',
};

/** Ported from the legacy controller so prompts stay asset-agnostic. */
function buildPrompt(intent: GenerationIntent, notes: string, sprite: SpriteData | null): string {
  const alternative = sprite ? activeAlternative(sprite) : null;
  const dimensions = alternative
    ? `${alternative.width}x${alternative.height}px`
    : 'the provided source size';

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
    notes.trim() ? `\nAdditional notes: ${notes.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
