/**
 * Detection options. Every control sits in one column next to the preview it
 * changes, shows its current value, and — when square-crop mode makes a
 * background control meaningless — disables itself and says why instead of
 * silently doing nothing.
 */
import { useStore } from '../../state/store';
import { dispatchOption } from '../dispatch';
import { Button } from '../primitives/Button';
import { SelectField, SliderField, ToggleField } from '../primitives/Fields';

/** Legacy `index.html` scale menu, ported verbatim so muscle memory survives. */
const SCALE_OPTIONS: ReadonlyArray<{ value: string; label: string; group: 'down' | 'up' }> = [
  { value: '0.0078125', label: '÷128 — 8 px from 1024', group: 'down' },
  { value: '0.015625', label: '÷64 — 16 px from 1024', group: 'down' },
  { value: '0.03125', label: '÷32 — 32 px from 1024', group: 'down' },
  { value: '0.0625', label: '÷16 — 64 px from 1024', group: 'down' },
  { value: '0.125', label: '÷8 — 128 px from 1024', group: 'down' },
  { value: '0.25', label: '÷4 — quarter size', group: 'down' },
  { value: '0.5', label: '÷2 — half size', group: 'down' },
  { value: '1', label: '1× — original size', group: 'up' },
  { value: '2', label: '2×', group: 'up' },
  { value: '3', label: '3×', group: 'up' },
  { value: '4', label: '4×', group: 'up' },
  { value: '6', label: '6×', group: 'up' },
];

const MIN_SIDES = [2, 4, 8, 16, 32, 64] as const;

function scaleLabel(scale: number | 'auto'): string {
  if (scale === 'auto') return 'Auto';
  const match = SCALE_OPTIONS.find((option) => Number(option.value) === scale);
  return match ? match.label.split(' — ')[0] ?? String(scale) : `${scale}×`;
}

export interface OptionsPanelProps {
  onRerun: () => void;
  rerunDisabledReason?: string | undefined;
  /** The sprites on screen were produced with different options. */
  stale?: boolean;
}

export function OptionsPanel({ onRerun, rerunDisabledReason, stale = false }: OptionsPanelProps) {
  const options = useStore((state) => state.options);
  const squareCrop = options.squareCropMode;
  const bgReason = squareCrop ? 'Square crop keeps the original background' : undefined;
  const minSide = Math.max(1, Math.round(Math.sqrt(options.minSpriteSize)));

  return (
    <section className="panel options" aria-labelledby="options-title">
      <div className="panel__head">
        <h2 className="panel__title" id="options-title">
          Detection
        </h2>
        {stale ? (
          <span className="stale-flag" role="status">
            Not applied yet
          </span>
        ) : null}
        {/* Changing an option changes nothing on screen until this runs, so
            while that is true it becomes the loud control in the panel — an
            accent boundary, not an accent fill. `variant="primary"` here put a
            second filled green on screen next to Export, and "exactly one
            filled accent control" is the rule this UI holds itself to. */}
        <Button
          size="sm"
          attention={stale}
          onClick={onRerun}
          disabledReason={rerunDisabledReason}
          title="Run detection again with the current options"
        >
          ↺ Re-run detection
        </Button>
      </div>

      <fieldset className="options__group">
        <legend className="options__legend">Background</legend>
        <ToggleField
          id="opt-square-crop"
          label="Square crop"
          value={options.squareCropMode}
          onLabel="Square, background kept"
          offLabel="Tight crop, background removed"
          help="Slices 1:1 tiles and leaves the original background in place."
          onChange={(value) => dispatchOption('squareCropMode', value)}
        />

        <ToggleField
          id="opt-enclosed-bg"
          label="Remove enclosed background"
          value={options.removeEnclosedBackground}
          onLabel="Holes removed"
          offLabel="Holes kept"
          disabledReason={bgReason}
          help="Clears background-coloured pockets trapped inside a silhouette."
          onChange={(value) => dispatchOption('removeEnclosedBackground', value)}
        />

        <SliderField
          id="opt-tolerance"
          label="Background tolerance"
          value={options.backgroundTolerance}
          min={0}
          max={120}
          disabledReason={bgReason}
          help="How far a pixel may drift from the sampled background and still be erased."
          onChange={(value) => dispatchOption('backgroundTolerance', value)}
        />


        <SliderField
          id="opt-edge-trim"
          label="Edge trim"
          value={options.edgeTrim}
          min={0}
          max={4}
          unit=" px"
          disabledReason={bgReason}
          help="Erosion passes that strip background fringe from alpha edges."
          onChange={(value) => dispatchOption('edgeTrim', value)}
        />

        <SliderField
          id="opt-inner-stroke"
          label="Inner stroke"
          value={options.innerStroke}
          min={0}
          max={100}
          step={5}
          unit=" %"
          disabledReason={bgReason}
          help="Darkens edge pixels to hide colour fringing."
          onChange={(value) => dispatchOption('innerStroke', value)}
        />
      </fieldset>

      <fieldset className="options__group">
        <legend className="options__legend">Slicing</legend>
        <SliderField
          id="opt-merge-gap"
          label="Merge gap"
          value={options.mergeGap}
          min={0}
          max={40}
          unit=" px"
          help="Regions closer than this are treated as one sprite."
          onChange={(value) => dispatchOption('mergeGap', value)}
        />

        <SliderField
          id="opt-padding"
          label="Padding"
          value={options.padding}
          min={0}
          max={20}
          unit=" px"
          help="Transparent margin added around each detected region."
          onChange={(value) => dispatchOption('padding', value)}
        />



        <SelectField
          id="opt-min-size"
          label="Minimum sprite"
          value={String(minSide)}
          valueLabel={`≥ ${minSide} px side (${options.minSpriteSize} px²)`}
          help="Blobs smaller than this are treated as noise."
          onChange={(value) => dispatchOption('minSpriteSize', Number(value) * Number(value))}
        >
          {MIN_SIDES.map((side) => (
            <option key={side} value={side}>
              {side} px side — {side * side} px²
            </option>
          ))}
        </SelectField>

      </fieldset>

      <fieldset className="options__group">
        <legend className="options__legend">Export</legend>
        <SelectField
          id="opt-export-scale"
          label="Export scale"
          value={options.exportScale === 'auto' ? 'auto' : String(options.exportScale)}
          valueLabel={scaleLabel(options.exportScale)}
          help="Nearest-neighbour resize applied on export only."
          onChange={(value) =>
            dispatchOption('exportScale', value === 'auto' ? 'auto' : Number(value))
          }
        >
          <option value="auto">Auto — detect pixel blocks</option>
          <optgroup label="Scale down — AI render to pixel art">
            {SCALE_OPTIONS.filter((option) => option.group === 'down').map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </optgroup>
          <optgroup label="Keep or scale up">
            {SCALE_OPTIONS.filter((option) => option.group === 'up').map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </optgroup>
        </SelectField>
      </fieldset>
    </section>
  );
}
