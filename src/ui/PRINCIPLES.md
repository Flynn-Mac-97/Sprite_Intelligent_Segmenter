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
`styles/tokens.css` only. Contrast for every pair shipped, in both themes, is
measured in the header comment of that file (4.5:1 text, 3:1 large text and
control boundaries).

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
| Visibility | Every field prints its current value beside its label (`Merge gap … 4 px`, `Square crop … Tight crop, background removed`, `Export scale … Auto`), plus a one-line explanation of what it does. |
| Feedback | The value readout updates on every input event; the value is in the store immediately, and *Re-run detection* is right there to apply it to pixels. |
| Constraints | Square-crop mode makes the background controls meaningless, so tolerance, edge trim, inner stroke and enclosed-background disable themselves and print *"Square crop keeps the original background"* under the control. Re-run is disabled during a run, with the reason. |
| Mapping | The column sits immediately left of the preview it changes; sliders increase left→right in the direction the readout increases. |
| Consistency | One field shell — label, value, control, note — for sliders, selects, text and toggles alike. |
| Affordance | Native range/select/checkbox behaviour, so drag, arrow keys, Home/End and type-ahead all work without re-implementation. |

### Job status and Cancel (`panels/StatusBar.tsx`)

| | |
|---|---|
| Visibility | A permanently mounted status line: stage name, percentage, and a coloured dot for idle / running / done / error. The *track* and Cancel appear only while a job runs — a bar that stays 100 % full all session after a 46 ms detection is the loudest thing on a screen where nothing is happening. |
| Feedback | `role="status" aria-live="polite"` re-announces on each stage and ratio change (the pipeline promises a tick at least every 500 ms); the bar animates while running. |
| Constraints | Cancel is absent when there is no job: an affordance that can never fire is worse than none. |
| Mapping | Progress bar fills left→right in proportion to `ratio`; Cancel sits inside the same bar as the progress it stops. |
| Consistency | Same danger-button vocabulary as every other destructive action. |
| Affordance | Bar reads as a meter, Cancel reads as a button. |
| Latency | Cancel bumps the run id and calls `analyze().cancel()` synchronously from a ref, so the UI is idle in the same frame regardless of worker teardown. |

### Zoom and pan (`panels/WorkspacePanel.tsx`)

| | |
|---|---|
| Visibility | The current zoom is printed between the buttons — including what Fit resolved to (`Fit 1/2×`) — and the pointer's source coordinate is live in the panel head (`x 128, y 44`). |
| Feedback | Every step re-lays out the canvas immediately; above 4× a pixel grid appears, so a 1 px nudge is a visible move rather than an act of faith. |
| Constraints | The steps are whole sampling ratios — 1/16 … 1/2, then 1 … 16 — so a source pixel is always a whole number of screen pixels or a whole number of source pixels per screen pixel. Fit is measured from the scroll container, so it genuinely shows the whole sheet at any window size; stepping out of Fit reads its measured value, so "zoom out" always goes out. Each end stops with its reason. |
| Mapping | `+` / `−` / `0`, Ctrl+scroll, space-drag and middle-drag — the bindings every pixel editor uses. Space only pans while the pointer is over the canvas and no region holds focus, because Space means "mark" in the overlay. |
| Consistency | Same buttons, same disabled-with-reason rule as everywhere else. |
| Affordance | The canvas scrolls, shows a grab cursor while the pan modifier is held, and never smooths a pixel. |

### Detection staleness (`panels/OptionsPanel.tsx`, `panels/WorkspacePanel.tsx`)

| | |
|---|---|
| Visibility | Changing any option marks the two places that are now lying: the options panel reads *Not applied yet*, the preview head reads *Options changed — re-run to apply*, and the region overlay dims. |
| Feedback | The marks appear on the first input event and clear the moment a run finishes. |
| Constraints | Nothing is disabled — the old results stay usable — but the UI stops implying they reflect the settings on screen. |
| Mapping | Re-run detection becomes the filled accent control while the difference exists, so the fix is the loudest thing in the panel that caused it. |
| Consistency | Same warn colour and pill shape as every other "this is not what you think" marker. |
| Affordance | A control that changes a number now says whether the number has reached the pixels. |

### Preview surface picker (`panels/WorkspacePanel.tsx`)

| | |
|---|---|
| Visibility | Three radios, each with a swatch of the actual surface; the checked one is accented and `aria-checked`. |
| Feedback | Workspace canvas, every card and the modal viewer change together on click. |
| Constraints | No invalid state — always three choices. |
| Mapping | Sits in the header of the panel whose backdrop it changes; the swatch *is* the surface. |
| Consistency | One choice governs all three surfaces, so alpha never reads differently in two places. |
| Affordance | Radio group semantics: arrow keys select, as users expect. |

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
| Feedback | Selection, rename, and alternative switching repaint the card at once and update the header count and the undo label. |
| Constraints | The alternative stepper is `aria-disabled` with "This sprite has one alternative" when there is nothing to step through; an empty grid explains what to change rather than showing nothing. |
| Mapping | Grid semantics (`role="grid"`, `aria-rowcount`/`aria-colcount`) with the column count derived from the real layout width, so ↓ moves down one visual row. |
| Consistency | Enter opens, Space selects, Delete removes — the same three keys as the region overlay. |
| Focus | Delete unmounts the card holding focus, so the grid carries focus to the next sprite by index (the previous one when the deleted card was last, the empty state when it was the only one). Losing your place in a grid is how a keyboard-only correction pass turns into a Tab-from-the-top pass. |
| Affordance | Card looks like a card, the name looks like a field, the checkbox looks like a checkbox, the preview is `cursor: zoom-in`. |
| Scale | Rows are virtualized (`@tanstack/react-virtual`), so hundreds of sprites keep the same response; focus and `scrollToIndex` are driven together so the roving tabindex never lands on an unmounted row. |

### Bulk actions — select all / none, name prefix, export (`panels/ResultsPanel.tsx`)

| | |
|---|---|
| Visibility | Each button names its scope: *Apply to 6*, *Export 5 selected*. The count is on the button, not in the user's head. |
| Feedback | Every card updates at once; the status line reports what was exported. |
| Constraints | *Select none* is disabled when nothing is selected; *Apply* until a prefix is typed and something is selected; *Export* while a run is going or nothing is selected — each with its reason. |
| Progress | Export is a job, not a freeze: the measure pass runs in time-sliced bands (`src/ui/export.ts`) reporting `Measuring sprites (25/41)`, then the manifest, then the archive, with Cancel live throughout and the download suppressed if it is pressed. |
| Scope | Every bulk control acts on the selection, the prefix included (`applyNamePrefix(prefix, { selectedOnly: true })`) — a rename that ignored the selection sitting next to *Select all* / *Select none* would be a trap. |
| Mapping | The toolbar sits directly above the grid it acts on. |
| Consistency | Same button primitive and same disabled-with-reason rule as the header. |
| Affordance | Export is the only filled accent control **on the screen** — re-run, generate and every toolbar action are outlined. The end of the workflow is the loudest thing in the room, and nothing competes with it. |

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
| Canvas | `+` / `−` / `0` | Zoom in, zoom out, fit |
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
  focusable, ≥3:1 against every surface it can appear on, in both themes.
- **One filled accent object on screen, and it is the deliverable.** Export
  owns `--accent` as a fill. Counts are outlined, held toggles are recessed
  with an underline, switches and checkboxes are neutral, and numeric readouts
  are `--text-primary` in the mono face. Everything that competed with the
  export button for the eye has been demoted.
- Interactive boundaries use `--border-strong` (≥3:1); `--border-subtle` is
  only ever decoration between two surfaces.
- The dimmed "not in export" card state stays above 4.5:1 after blending
  (measured 5.99:1 dark, 4.84:1 light).
- `--preview-*` tokens are a measuring surface for sprite alpha, never a text
  background.
- Type has a hierarchy: panel titles are `--font-size-lg` in `--text-primary`,
  above the `--font-size-md` body they head. `--font-mono` is reserved for
  numerals — dimensions, coordinates, counts, zoom, keys — and prose is
  `--font-sans`.
- Help text is revealed on hover or focus; only a *reason* a control is
  disabled is permanent. Nine detection fields cost nine sentences otherwise,
  and they are grouped (Background / Slicing / Export) rather than listed.
- Region chrome may not hide the artwork it describes: a two-tone stroke
  (`--region-stroke-dark` dashed over `--region-stroke-light`) reads over white
  sprites, black sprites and the checkerboard, and the index chip sits outside
  the rect, on hover or focus only.
