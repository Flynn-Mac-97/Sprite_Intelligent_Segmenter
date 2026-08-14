# Principled interface checklist

The scoring sheet for TARGET.md outcome 4: *"Two evaluators score each primary
control against the checklist; no primary control fails a principle."*

Norman's six, as used here:

| Principle | The question a control must answer |
|---|---|
| **Visibility** | Can I see what state this is in, without touching it? |
| **Feedback** | Does something visibly change the moment I act? |
| **Constraints** | When an action is impossible, am I stopped *and told why*? |
| **Mapping** | Does the control sit next to, and move like, the thing it changes? |
| **Consistency** | Is this the same vocabulary as every other panel? |
| **Affordance** | Does it look like the thing it is — pressable, droppable, editable? |

Everything below is implemented in `src/ui/**` and styled from
`styles/tokens.css` only.

Contrast is **measured, not asserted here**. `test/contrast.test.ts` parses
`styles/tokens.css` and `styles/app.css`, mounts this app, drives it through its
states, and composites every paint outward through its real ancestors — every
background, every wash, every group `opacity` — before measuring: 332 pairs, both
themes, against 4.5:1 for text and 3:1 for boundaries and graphical indicators.
It also fails if a colour token is never measured, or if a dimmed state is added
without one, so its coverage cannot lapse quietly. Read the table with
`CONTRAST_TABLE=1 npx vitest run --project node test/contrast.test.ts`. Any ratio
quoted in this document is a quotation of that test's output, not a claim
maintained by hand — the hand-maintained version of this table shipped six
failing pairs.

---

## Primary controls

### Import — drop zone (`panels/DropZone.tsx`)

| | |
|---|---|
| Visibility | Accepted formats and the offline promise are printed in the zone; the header shows the loaded file name and source dimensions once imported. |
| Feedback | `data-dragging` swaps the dashed boundary for a solid accent one and the label changes to "Release to import"; the status bar moves to *Decoding image…* on drop. |
| Constraints | A run already in flight sets `disabledReason="An image is already being processed"`, shown in the sub-label and as the tooltip; the control stops acting rather than queueing a second job. |
| Mapping | The whole panel is the target — the thing you drop onto is the thing that accepts the drop, not a small button inside it. |
| Consistency | It is a `<button>`, so Enter and Space work exactly as they do on every other button in the app. |
| Affordance | Dashed boundary, upload glyph, lift on hover: the standard "drop here" shape. |

### Theme toggle (`panels/HeaderBar.tsx`)

| | |
|---|---|
| Visibility | The button carries its current value as a hint: `☾ Theme Dark` / `☀ Theme Light`. |
| Feedback | Every surface repaints on the same click; the choice is written to `localStorage` and re-applied before first paint by `index.html`. |
| Constraints | Always available — there is no state in which a theme cannot be switched. |
| Mapping | Sits in the header, which is the only chrome that spans the whole app it repaints. |
| Consistency | Same button primitive, same hint slot as undo/redo. |
| Affordance | Raised button with a border that clears 3:1 against its background in both themes. |

### Undo / Redo (`panels/HeaderBar.tsx`, `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`)

| | |
|---|---|
| Visibility | Each button prints the label of the command it will reverse — `↶ Undo · Move region` — from `useHistory()`, and `—` when the stack is empty. |
| Feedback | The label changes on every dispatch, and the affected sprite or region repaints immediately. |
| Constraints | Empty stack sets `disabledReason` ("Nothing to undo yet" / "Nothing to redo"), read out by AT via `aria-disabled` and shown on hover. |
| Mapping | Shortcut mirrors the platform convention; the keyboard path and the buttons drive the same `store.undo()/redo()`. |
| Consistency | The shortcut yields to text fields, so typing in a name or prompt keeps its own native undo. |
| Affordance | Pressable button plus a permanently visible label — history is never a hidden mode. |

### Detection options (`panels/OptionsPanel.tsx`)

Sliders: background tolerance, merge gap, padding, edge trim, inner stroke.
Toggles: square crop, remove enclosed background. Selects: minimum sprite,
export scale.

| | |
|---|---|
| Visibility | Every field prints its current value beside its label (`Merge gap … 4 px`, `Square crop … Tight crop, background removed`, `Export scale … Auto`), plus a one-line explanation of what it does. The explanation is reachable, not just visible: it is `aria-describedby`'d and rendered (opacity-hidden, never `display: none`, which would delete it from the accessibility tree), and its line is reserved whether it is showing or not — measured, revealing all nine notes moves the other fields by 0 px. |
| Feedback | The value readout updates on every input event; the value is in the store immediately, and *Re-run detection* is right there to apply it to pixels. |
| Constraints | Square-crop mode makes the background controls meaningless, so tolerance, edge trim, inner stroke and enclosed-background disable themselves and print *"Square crop keeps the original background"* under the control. Re-run is disabled during a run, with the reason. |
| Mapping | The column sits immediately left of the preview it changes; sliders increase left→right in the direction the readout increases. |
| Consistency | One field shell — label, value, control, note — for sliders, selects, text and toggles alike. |
| Affordance | Native range/select/checkbox behaviour, so drag, arrow keys, Home/End and type-ahead all work without re-implementation. |

### Job status and Cancel (`panels/StatusBar.tsx`)

| | |
|---|---|
| Visibility | A permanently mounted status line: stage name, percentage, and a coloured dot for idle / running / done / error. The *track* and Cancel appear only while a job runs — a bar that stays 100 % full all session after a 46 ms detection is the loudest thing on a screen where nothing is happening. The bar's accessible name is whatever is actually running (`job.stage` for a pipeline run, the job's own message for an export), never a hard-coded "Detection progress". |
| Feedback | `role="status" aria-live="polite"` re-announces on each stage and ratio change (the pipeline promises a tick at least every 500 ms); the bar animates while running. Export ticks once per sprite measured, not once per time-slice. The dot's pulse is bounded below: it used to fade to 0.35, which composited to 2.32:1 dark and 1.70:1 light — the only mark that says "a job is running" vanished for half of every second. It breathes between 0.7 and 1 now, measured at its dimmest frame. |
| Constraints | Cancel is absent when there is no job: an affordance that can never fire is worse than none. When it is present it always fires — there is no longer a phase it cannot act on. Both the pipeline and `core/export/zip.exportArchive` take the same `CancelSignal` and check it between units of work (before each sprite, after the loop, either side of the DEFLATE pass), so *"Cancel is live throughout"* is now literally true rather than true-until-75 %. |
| Recoverable | A cancelled export ends exactly where a cancelled detection ends: status idle, *"Cancelled — nothing was changed"*, no file downloaded, no sprite touched. Both read the same constant, because they mean the same thing and two wordings would imply two outcomes. Exporting again immediately afterwards is a normal run. |
| Mapping | Progress bar fills left→right in proportion to `ratio`; Cancel sits inside the same bar as the progress it stops. |
| Consistency | Same danger-button vocabulary as every other destructive action. |
| Affordance | Bar reads as a meter, Cancel reads as a button. |
| Latency | Cancel bumps the run id and calls `analyze().cancel()` synchronously from a ref, so the UI is idle in the same frame regardless of worker teardown. |

### Zoom and pan (`panels/WorkspacePanel.tsx`)

| | |
|---|---|
| Visibility | The current zoom is printed between the buttons and the pointer's source coordinate is live in the panel head (`x 128, y 44`). **Fit prints the ratio it actually resolved to, as a percentage — `Fit (54%)`, not `Fit 1/2×`.** `1/N ×` is reserved for exact reciprocals. The old label rounded, so any fit in (0.4, 0.667) printed "1/2×": `large-1024.png` fits at 0.541 and was labelled 1/2× — 9 % off, up to 33 % at the edge of that range — while a fractional ratio under `image-rendering: pixelated` drops whole rows and columns, which is how a 1–2 px stroke disappears at the exact zoom a survey pass uses. |
| Feedback | Every step re-lays out the canvas immediately; above 4× a pixel grid appears and the transparency checker halves its cell, so a 1 px nudge and a 1 px hole are both visible rather than acts of faith. |
| Constraints | The steps are whole sampling ratios — 1/16 … 1/2, then 1 … 16 — so a source pixel is always a whole number of screen pixels or a whole number of source pixels per screen pixel. Fit is measured from the scroll container, so it genuinely shows the whole sheet at any window size; stepping out of Fit reads its measured value, so "zoom out" always goes out. Each end stops with its reason. |
| Pixel-exact survey | **Snap** turns Fit into a whole ratio without losing the survey: it prints the ratio it will take (`Snap 1/2×`) and picks the largest exact step that *still shows the whole sheet* — rounded down, because rounding up would crop the one thing Fit exists to show. When Fit is already exact it is disabled with that as the reason. |
| Mapping | `+` / `−` / `0`, Ctrl+scroll, space-drag and middle-drag — the bindings every pixel editor uses. Ctrl+scroll is a *native* listener registered `{ passive: false }`: React 19 registers its own `wheel` root listener passively, so `preventDefault()` in an `onWheel` prop is a no-op and the documented zoom used to scroll the page at the same time. Space only pans while the pointer is over the canvas and no region holds focus, because Space means "mark" in the overlay. |
| Consistency | Same buttons, same disabled-with-reason rule as everywhere else. |
| Affordance | The sheet is drawn as an artboard — a 1 px `--border-strong` rect and a shadow, centred on a sunken bed — so "off the edge of the sheet" and "transparent" are different-looking things. Centring is `place-content: safe center`: plain `center` puts the overflow of an oversized sheet outside the scrollable region (measured at 8× on a 1024² sheet: 4426 of 8192 px reachable), `safe` centres only while the sheet fits. The canvas scrolls, shows a grab cursor while the pan modifier is held, and never smooths a pixel. |

### Detection staleness (`panels/OptionsPanel.tsx`, `panels/WorkspacePanel.tsx`)

| | |
|---|---|
| Visibility | Changing any option marks the two places that are now lying: the options panel reads *Not applied yet*, the preview head reads *Options changed — re-run to apply*, and the region overlay dims. |
| Feedback | The marks appear on the first input event and clear the moment a run finishes. |
| Constraints | Nothing is disabled — the old results stay usable — but the UI stops implying they reflect the settings on screen. |
| Mapping | Re-run detection takes an accent *boundary and label* while the difference exists, so the fix is the loudest thing in the panel that caused it — without becoming a second filled accent control next to Export (see the token rules). |
| Consistency | Same warn colour and pill shape as every other "this is not what you think" marker. |
| Affordance | A control that changes a number now says whether the number has reached the pixels. |

### Preview surface picker (`panels/WorkspacePanel.tsx`)

| | |
|---|---|
| Visibility | Three radios, each with a swatch of the actual surface; the checked one is accented and `aria-checked`. The checker swatch is the shipped checker, so what the radio shows is what the canvas paints — including the 1.8:1 separation that makes it readable as a pattern rather than a flat field. |
| Feedback | Workspace canvas, every card and the modal viewer change together on click. |
| Constraints | No invalid state — always three choices. |
| Mapping | Sits in the header of the panel whose backdrop it changes; the swatch *is* the surface. |
| Consistency | One choice governs all three surfaces, so alpha never reads differently in two places. |
| Affordance | **A real radio group, to the W3C APG pattern**: the checked radio is the group's one tab stop (roving tabindex), ← ↑ move the choice back and → ↓ move it on, both wrapping, Home/End jump to the ends, and selection and focus move *together* — asserted in `test/dom/zoom.test.tsx`, which also holds every other `role="radiogroup"` in the app to the same contract. This line used to read "arrow keys select, as users expect" over markup with no key handler and three separate tab stops. That is the worst of the three options available: a screen reader reads out "1 of 3, use the arrow keys" because the role says so, and then the arrow keys do nothing. Announcing a pattern is a promise to implement it; the alternative was to drop to `<button aria-pressed>`, and that was rejected because three mutually exclusive choices *are* a radio group — the semantics were right and only the behaviour was missing. |

### Region editing surface (`panels/RegionEditor.tsx`)

| | |
|---|---|
| Visibility | Each region is outlined and numbered on the canvas; the focused one is accented and grows eight handles; marked-for-merge regions turn to a dashed warn boundary; the toolbar prints the current mode ("Browsing — arrows walk regions, Enter edits" / "Editing — arrows nudge, ⇧arrows resize, Enter confirms") and the marked count. |
| Feedback | Drags update the outline live and commit one undoable command on release; each key nudge dispatches immediately and shows up in the undo label. |
| Constraints | Split and Delete need a focused region, Merge needs two or more marked — each says so instead of failing on click. Geometry is clamped to the source bounds and to `MIN_REGION_SIZE` by `core/model/regionOps`. |
| Pixels | A re-crop reproduces the worker's own rule (`pipeline.worker.ts:208-219`): the cleaned sheet in tight mode, and in square-crop mode the *raw* colours composited through the cleaned alpha by `core/imageOps.squareCropPixels` — so a hand-edited sprite and a detected one carry identical pixel semantics into one export. |
| Focus | Split, merge, delete and undo move `focusedSpriteId` themselves and unmount the region that held the ring; the overlay follows that focus, so a keyboard user is never stranded on `<body>` mid-edit. |
| Mapping | Arrows walk to the region that is actually in that direction (nearest centre, straight ahead preferred); the eight handles pull the edges they sit on; a vertical split cuts where the label says it cuts. |
| Consistency | Space marks here and selects in the grid — in both places Space means "add to a set". Enter means "open/act" in both. |
| Affordance | Handles are grabbable squares with directional cursors; the empty canvas drags out a dashed draft rectangle; every toolbar button prints its shortcut. |

### Sprite grid and cards (`panels/SpriteGrid.tsx`, `panels/SpriteCard.tsx`)

| | |
|---|---|
| Visibility | Each card shows the pixels on the chosen surface, the editable name, the exported dimensions, the export checkbox and `n/m` alternatives; deselected cards dim (still above 4.5:1) and the header counts "N selected for export". |
| Relative size | **One thumbnail ratio for the whole sheet**, derived from the largest sprite on it and snapped to a whole sampling ratio, so a bigger sprite always draws bigger. Scaling each card to its own box inverted that: measured in a real frame, a 49×49 sprite took `floor(104/49) = 2` and drew ~74 px while a 65×65 sprite took `floor(104/65) = 1` and drew ~60 px. Verified on `large-1024.png`: 24 cards, one ratio (1/4), zero pairs where the smaller sprite draws larger. The cost is honest — one outsized region shrinks every thumbnail on that sheet, because on that sheet it really is eleven times the size of the others. |
| Feedback | Selection, rename, and alternative switching repaint the card at once and update the header count and the undo label. |
| Constraints | The alternative stepper is `aria-disabled` with "This sprite has one alternative" when there is nothing to step through; an empty grid explains what to change rather than showing nothing. |
| Mapping | Grid semantics (`role="grid"`, `aria-rowcount`/`aria-colcount`) with the column count derived from the real layout width, so ↓ moves down one visual row. |
| Consistency | Enter opens, Space selects, Delete removes — the same three keys as the region overlay. |
| Focus | Delete unmounts the card holding focus, so the grid carries focus to the next sprite by index (the previous one when the deleted card was last, the empty state when it was the only one). Losing your place in a grid is how a keyboard-only correction pass turns into a Tab-from-the-top pass. |
| Affordance | Card looks like a card, the name looks like a field, the checkbox looks like a checkbox, the preview is `cursor: zoom-in`. |
| Scale | Rows are virtualized (`@tanstack/react-virtual`) in **both** scroll worlds, so hundreds of sprites keep the same response; focus and `scrollToIndex` are driven together so the roving tabindex never lands on an unmounted row. Wide and tall, the grid is its own scroll container and windows against itself. Narrow or short, the page is the only scroller and the grid flows into it at full height (`overflow-y: visible`, which the component reads back) and windows against the *window* instead. Measured at 900 × 880 on `dense-48.png`: 20 of 48 cards mounted, against 48 of 48 if the switch is removed. |

### Bulk actions — select all / none, name prefix, export (`panels/ResultsPanel.tsx`)

| | |
|---|---|
| Visibility | Each button names its scope: *Apply to 6*, *Export 5 selected*. The count is on the button, not in the user's head. |
| Feedback | Every card updates at once; the status line reports what was exported. |
| Constraints | *Select none* is disabled when nothing is selected; *Apply* until a prefix is typed and something is selected; *Export* while a run is going or nothing is selected — each with its reason. |
| Progress | Export is a job, not a freeze, and the bar moves through all of it: `Measuring sprites (25/41)` once per sprite (0–60 %), `Building manifest` (60–75 %), then `Writing PNGs (25/41)` and `Packing the atlas and compressing` (75–100 %), the last quarter fed by `exportArchive`'s own work units — one per sprite plus one for the atlas encode and DEFLATE, which advances fractionally from JSZip's metadata. No phase holds a fixed percentage, and the download is suppressed if Cancel is pressed. |
| Scope | Every bulk control acts on the selection, the prefix included (`applyNamePrefix(prefix, { selectedOnly: true })`) — a rename that ignored the selection sitting next to *Select all* / *Select none* would be a trap. |
| Mapping | The toolbar sits directly above the grid it acts on. |
| Consistency | Same button primitive and same disabled-with-reason rule as the header. |
| Affordance | Export is the only accent-**filled** control on the screen — re-run, generate, every toolbar action, every slider thumb and every toggle are outlined, neutral or recessed. The end of the workflow is the loudest thing in the room, and nothing competes with it. Counted in Chrome in both themes: one element whose computed `background-color` is `--accent`, and it is the Export button. |

### Sprite viewer — modal dialog (`panels/SpriteViewer.tsx`)

| | |
|---|---|
| Visibility | Title, source size, **export** size with the resolved scale, and the preview zoom (`4× nearest neighbour`) are all printed in the header. |
| Feedback | Alternative steps repaint the canvas immediately and update `n/m` plus the label. |
| Constraints | Stepper disabled with "Only one alternative"; Escape and the backdrop always close. |
| Mapping | Left/Right arrows step alternatives in the same direction as the ‹ › buttons, from the moment the dialog opens — the listener is native and on the dialog node itself, because react-aria focuses that node and its `filterDOMProps` allowlist drops `onKeyDown` from a `<Dialog>` prop. |
| Consistency | Same stepper, same button, same preview surface as the card it came from. |
| Affordance | Backdrop scrim and shadow mark it as a layer above the app; the pixel preview is integer-scaled with `imageSmoothingEnabled = false`, so it never lies about a pixel. |
| APG | Built on `react-aria-components` `ModalOverlay`/`Modal`/`Dialog`: focus moves in on open, Tab and Shift+Tab stay inside, the page behind is inert, Escape closes, and focus returns to the card that opened it (`ResultsPanel.closeViewer` re-asserts the trigger for a short window, because react-aria's own restore can land on `<body>` under StrictMode's double mount). Verified in Chrome: focus enters the dialog, seven Tabs stay inside, Escape returns focus to the exact opening card. |

### Generation panel (`panels/GenerationPanel.tsx`)

| | |
|---|---|
| Visibility | Intent, count and notes each print their current value; the prompt preview shows the exact text that would be sent and its length; the panel header shows the plan and remaining balance when the service reports them. |
| Feedback | Editing intent or notes rewrites the prompt preview immediately; *Copy prompt* confirms with ✓ Copied; the button reads *Generating…* while a request is in flight. |
| Constraints | **No API-key field exists.** The hosted service holds the credential. Availability comes from `generationClient.probeCapability()` and the panel prints the server's own reason (offline, no session, quota) — never a hostname check. With no sprites selected it says so instead of sending an empty request. |
| Mapping | The panel sits under the options it complements and acts on the same selection the export button reports. |
| Consistency | Same fields, same disabled-with-reason rule, same button vocabulary as the rest of the app. |
| Affordance | The prompt is a real, readable textarea (editable exactly when the intent is *Custom*); style references appear as thumbnails with their own remove buttons. |
| Non-destructive | Results are appended as alternatives via `addAlternative`; the baseline crop is never overwritten (`AGENTS.md:113`). |
| One debit per attempt | The request id is derived from (sprite, prompt, count) and cached until that sprite succeeds, so pressing Generate again after a failure replays the same id and the service can refuse to charge twice. |
| Partial runs are reported | Sprites settle one by one: a failure at sprite 7 of 12 no longer strands 8–12 unrun, and the banner names which sprite failed, the service's own next step, and how many others went with it. |

---

## Keyboard map

| Where | Key | Action |
|---|---|---|
| Anywhere | `Ctrl/Cmd+Z` | Undo (skipped inside text fields) |
| Anywhere | `Ctrl/Cmd+Shift+Z`, `Ctrl/Cmd+Y` | Redo |
| Anywhere | `?` | Open the shortcuts dialog (same modal contract as the viewer) |
| Canvas | `+` / `−` / `0` | Zoom in, zoom out, fit (Snap is a button; it has no key) |
| Canvas | `Ctrl` + scroll | Zoom |
| Canvas | `Space` + drag, middle-drag | Pan |
| Drop zone | `Enter` / `Space` | Open the file picker |
| Region overlay | `Tab` | Enter the overlay (roving tabindex) |
| Region overlay | `← ↑ ↓ →` | Walk to the nearest region in that direction |
| Region overlay | `Enter` | Toggle edit mode on the focused region |
| Region overlay (editing) | `← ↑ ↓ →` | Nudge by 1 px |
| Region overlay (editing) | `Ctrl + arrows` | Nudge by 10 px |
| Region overlay (editing) | `Shift + arrows` | Resize from the east/south edge (`Ctrl` for ×10) |
| Region overlay | `Space` | Mark / unmark for merge |
| Region overlay | `M` | Merge marked regions (needs ≥ 2) |
| Region overlay | `S` / `Shift+S` | Split the focused region vertically / horizontally |
| Region overlay | `A` | Add a region at the centre of the sheet |
| Region overlay | `Delete` / `Backspace` | Remove the focused region |
| Region overlay | `Escape` | Leave edit mode, then clear marks |
| Sprite grid | `← ↑ ↓ →` | Move the roving focus (↓/↑ by one visual row) |
| Sprite grid | `Home` / `End` | First / last sprite |
| Sprite grid | `PageUp` / `PageDown` | Three rows |
| Sprite grid | `Enter` | Open the sprite viewer |
| Sprite grid | `Space` | Toggle "include in export" |
| Sprite grid | `F2` | Edit the name in place (`Enter` commits, `Escape` reverts) |
| Sprite grid | `[` / `]` | Previous / next alternative |
| Sprite grid | `Delete` / `Backspace` | Delete the sprite |
| Surface picker | `Tab` | Enter the group, at the checked option (one stop for all three) |
| Surface picker | `← ↑` / `→ ↓` | Move the choice, wrapping; focus follows it |
| Surface picker | `Home` / `End` | First / last surface |
| Viewer | `Tab` / `Shift+Tab` | Cycle inside the dialog only |
| Viewer | `← →` | Previous / next alternative |
| Viewer | `Escape` | Close and return focus to the card |

## Token rules this UI holds itself to

- Every colour, font size, space, radius, shadow, duration and focus value in
  `styles/app.css` and in every component is a `var(--token)` from
  `styles/tokens.css`. No raw hex, `rgb()`, or px font size exists outside that
  file; raw numbers appear only for structural geometry (track widths, canvas
  boxes, z-index).
- One focus ring — `--focus-ring-color/-width/-offset` — on everything
  focusable, ≥3:1 against every backdrop it can land on, in both themes. That
  set is bigger than it looks and the test enumerates it: four UI surfaces, both
  cells of the checker, and both preview extremes, because the region overlay is
  a tab stop sitting on whichever surface the operator picked. Two of those
  fight, and between them they *pin* the ring's luminance rather than leave it
  to taste — white preview caps it, the lighter checker cell floors it, and the
  window between is 0.033 wide. The dark ring was a near-white cyan at 1.40:1 on
  `--preview-light`; it is now the same hue at the luminance that clears
  everything (3.15:1 at the two ends, comfortable everywhere else).
- **The rule, stated once: `--accent` is a *fill* on exactly one control, and
  that control is Export.** Everything else that wants attention gets the
  accent as a boundary and a label — that is what *Re-run detection* wears
  while detection is stale (`Button attention`), and it is why re-run is not
  `variant="primary"`. Counts are outlined, held toggles are recessed with an
  underline, switches, checkboxes and **slider thumbs** are neutral
  (`--text-primary`), and numeric readouts are `--text-primary` in the mono
  face. Two non-controls keep the accent as a fill and are named here rather
  than hidden: the status dot and the progress fill, both of which exist only
  while a job runs — and while a job runs Export is disabled, so its fill is
  stripped. Counted in the running app, dark and light: **one** element with an
  accent background when idle.
- Interactive boundaries use `--border-strong` (≥3:1); `--border-subtle` is
  only ever decoration between two surfaces. The contrast test proves the second
  half rather than trusting it: every selector it excuses as decorative is
  checked against the rendered tree, and the suite fails if one of them lands on
  something interactive. That is how the sprite card's *preview* — a button that
  opens the viewer, wearing a 1.20:1 subtle edge — was found.
- **Dimming is for pictures, not for words.** `opacity` makes a group, so it
  takes the label, the boundary and the focus ring down with whatever it was
  aimed at. Three states were doing exactly that: a card excluded from the
  export (secondary text 3.92:1 dark / 2.86:1 light, its own edge 2.38 / 2.28),
  the drop zone while a run is going (its *reason* at 2.98:1), and a blocked
  generation panel (every label and the server's own explanation at 2.89:1). All
  three now say "withdrawn" with a recessed plate and a dashed edge — the same
  vocabulary as a disabled button — and fade only the artwork or the glyph.
  Nothing that carries a word is dimmed below the anchor, and inactive controls
  are held to 4.5:1 for their text even though WCAG 1.4.11 would excuse them:
  a control that refuses to act must still be able to say why.
- `--preview-*` tokens are a measuring surface for sprite alpha, never a text
  background — but "not text" is not "not measured". The checker's own two
  cells are held to **≥1.8:1** (shipped 1.81:1 dark, 1.80:1 light), because the
  question it answers — *transparent, or background the remover missed?* — is
  the question this whole tool serves, and at the 1.10:1 / 1.19:1 it used to
  ship it answered nothing. From 4× the cell halves to 8 px, so a single source
  pixel still contains more than one cell.
- Type has a hierarchy: panel titles are `--font-size-lg` in `--text-primary`,
  above the `--font-size-md` body they head. `--font-mono` is reserved for
  numerals — dimensions, coordinates, counts, zoom, keys — and prose is
  `--font-sans`.
- Help text is revealed on hover or focus; only a *reason* a control is
  disabled is permanent. Nine detection fields cost nine sentences otherwise,
  and they are grouped (Background / Slicing / Export) rather than listed. Two
  constraints on that reveal, both of which were broken: the note is never
  `display: none` (that removes it from the accessibility tree, and every
  field's `aria-describedby` pointed at it), and its line is reserved in the
  layout whether it is showing or not, so revealing help under the pointer does
  not shift the fields the pointer is travelling toward. A note longer than one
  line is drawn over the gap below on its own plate, `pointer-events: none`.
- Region chrome may not hide the artwork it describes: a two-tone stroke
  (`--region-stroke-dark` dashed over `--region-stroke-light`) reads over white
  sprites, black sprites and the checkerboard, and the index chip sits outside
  the rect, on hover or focus only. Three consequences the test forced, all of
  them this rule taken seriously:
  - **Every state keeps both tones.** When the border takes a state colour the
    outline flips to the opposite tone, because accent on `--preview-light` is
    1.76:1 and warn is 1.89:1 — a focused or marked region used to disappear on
    the one surface a light sprite is judged against. The eight resize handles
    wear the same pair; a pale fill with an accent edge measured 1.19:1 there.
  - **No wash inside the rect.** The focused region's 10% accent fill was chrome
    tinting the artwork underneath it, which this rule already forbade — and it
    tinted the backdrop the focus ring lands on, which is what made a single
    ring colour impossible to place at all.
  - **The region being edited is never dimmed.** Stale chrome still has to say
    where it is: at the old 0.45 both tones washed into the checker (2.74:1 dark,
    2.05:1 light), and because `opacity` groups, the focus ring inside went with
    them.
  The contract the test holds all of this to is *at least one tone clears 3:1
  against each preview surface* — the only honest promise a colour drawn over
  artwork nobody here chose can make — and it refuses that rule for anything
  that does not actually paint two tones.
