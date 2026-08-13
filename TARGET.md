# End-State Contract — Sprite Intelligent Segmenter

## Contract status

complete — baselines set by the assistant under delegation (2026-08-13), labelled SUGGESTION; any owner override reopens that row.

## North star

A sprite artist or tools engineer completes import → detect → correct → review → name → export of engine-ready sprites plus a manifest in one browser session, signed-out and offline; opted-in generation routes through the hosted metered service, which never exposes a provider credential nor keeps pixels.

## Authority and protected intent

- USER: enterprise-grade readiness; whole workflow in-browser; full feature coverage; Norman's design principles govern the interface; restrained game-dev visuals.
- USER (2026-08-13): production is a subscription token service — shared models via the site's server; export is one engine-neutral JSON manifest; bytes transit-only; core works signed-out offline; account gates generation; local dev keeps the env-key path.
- USER (`AGENTS.md:111-119`): regeneration non-destructive; generation separate from export/downscale; prompts asset-agnostic; alternatives model (`src/types.ts:12-30`) protected.
- SUGGESTION (assistant, delegated): reference machine = 4-core x86 laptop, 16 GB RAM, current Chrome; largest sheet = 4096×4096 RGBA; anchor = 4.5:1 text, 3:1 large text and control boundaries.

## Must-pass outcomes

1. **Round-trip completeness.** Any mis-detection is fixable in-app (split, merge, add, delete, resize); export carries sprites plus a versioned JSON manifest — frame rect, trim, pivot, source hash, provenance — valid against a schema.
2. **Operable and recoverable.** All state changes undo/redo; full keyboard operation including the modal viewer; the reference sheet processes without blocking the UI, with progress and cancel.
3. **Metered-service trust.** Browser never holds a provider credential; quota and debit decided server-side; bytes never persisted; failures actionable; provenance survives export.
4. **Principled interface.** Every primary control satisfies Norman's six principles on a published checklist — visibility, feedback, constraints, mapping, consistency, affordance; one token system governs all UI, verified in both themes at the anchor.

## Evidence map

| Reference | Tier / lane / mode | Transferable lesson | Non-transfer | Date | Confidence |
|---|---|---|---|---|---|
| Norman's Principles of Design (principles.design) | Secondary compilation of *Design of Everyday Things* | Visibility, feedback, constraints, mapping, consistency, affordance — checkable per control | No thresholds or style | 2026-08-13 | Med |
| W3C ARIA APG — Dialog (Modal) | Authoritative, official | Modal contains Tab/Shift+Tab, focus in on open, Escape closes, focus returns to trigger | Not perf or style | 2026-08-13 | High |
| TexturePacker export docs | First-party vendor doc; atlas formats | Finished pipeline ships image **plus** metadata (frame rects, trim, pivot) | Bin-packing, exporters | 2026-08-13 | Med |
| Inspected project source | LOCAL; read at frozen commit | Gaps: no region editing, no undo, no export metadata, browser-held key, unmanaged viewer focus, main-thread pixel work | Today, not target | `da26f13` | High |

## Acceptance matrix

| Priority | Outcome | Evidence / test / responsible evaluator | Pass | Boundary | Fail | Provenance | Feasibility / cost |
|---|---|---|---|---|---|---|---|
| P0 | 1. Round-trip | Corpus ≥10 sheets (grid, ragged, AI-gen, pre-cut, fringed) end to end; manifests schema-validated, adapter-loaded. Evaluator: tools engineer | Every sheet correct via in-app edits; manifests validate and load unedited | One sheet needs an external editor | Any sheet uncorrectable in-app, or manifest invalid | USER; TexturePacker SOURCE; LOCAL `src/exporter.ts:11-29` | Feasible; large |
| P0 | 2. Operable | Keyboard-only walkthrough (import → edit → undo/redo → viewer → export); 4096² run traced. Evaluator: QA engineer | Undo/redo restores identical pixels; viewer contains Tab, Escape closes, focus returns to trigger; run ≤20 s, no task over 50 ms, progress every 500 ms, cancel within 200 ms | One action not undoable, or 20-35 s | Mouse needed anywhere, no undo, focus escapes viewer, run over 35 s, or UI blocked | W3C APG SOURCE; baseline SUGGESTION; LOCAL `index.html:226`, `src/app.ts:655-712` | Feasible; large |
| P0 | 3. Metered-service trust | Deployed-build network/storage inspection; forced 401, quota, 429, timeout, outage; retry, double-submit; store audit. Evaluator: security reviewer | No provider credential client-side; quota and debit server-authoritative, one debit per generation under retry or double-submit; no bytes left server-side; failures name cause and next step; provenance survives export | Cached balance shown, corrected by a server call before spend | Provider key in browser, client-trusted balance, double-debit, bytes persisted, generic errors, or core needing sign-in | USER 2026-08-13; LOCAL `src/app.ts:1170-1188`, `1109-1140`, `714-731` | Feasible; large |
| P1 | 4. Principled interface | Two evaluators score each primary control against the checklist; token audit; contrast check; 5 first-run sessions. Evaluator: design owner | No primary control fails a principle; no colour or type value outside the token file; 4.5:1 text, 3:1 large text and control boundaries, both themes; ≥4 of 5 export unaided | One secondary control fails one principle, or 3 of 5 | Any primary control fails, anchor missed on a primary screen, or ≤2 of 5 | USER; Norman SOURCE; anchor SUGGESTION | Feasible; medium |

## Anti-goals

- Never overwrite `SpriteData.canvas` (`AGENTS.md:113`); never require an account, network, or provider for core detect/slice/export; never fold generation upscale into export scaling.
- No server-side asset persistence, no telemetry beyond metering, no browser-held provider key, no taste-only redesign.

## Unknowns and assumptions

- UNKNOWN (**non-blocking**): which controls count as primary (owner signs the list first); per-generation token-cost model.
- ASSUMPTION (INFERENCE): single-operator desktop browser; no multi-user editing. Baselines stand until the owner replaces them.

## Research appendix

**Capability:** P1 — browsing and local artifact inspection available.

**Artifact manifest** — repo `Sprite_Intelligent_Segmenter`, commit `da26f13d1eab6502a78cf2a5092851057300f05a`, tree clean at inspection:

- `src/app.ts:714-731` — regeneration gated by `window.location.hostname` check against `github.io`.
- `src/app.ts:1170-1188` — key read/written to `localStorage` in plaintext; `1109-1140` — key sent from browser in the `/api/regenerate` JSON body. Both are the BYO-key path the hosted build must drop.
- `index.html:226` + `src/app.ts:655-712` — `role="dialog" aria-modal="true"` viewer; Escape handled at document level; no focus move on open, no Tab containment, no focus return on close.
- `src/exporter.ts:11-29` — export writes only `<name>.png` ZIP entries; no frame/atlas metadata.
- `server/openrouter-core.mjs:12-84` — server supports a server-side key, but `body.apiKey` overrides it; the hosted build must reject that field.
- `src/processors/*`, `src/app.ts:311` — per-pixel work synchronous on the main thread; grep `Worker|OffscreenCanvas|requestIdleCallback` across `src/` → no matches.
- Grep `undo|redo|history` across `src/` → no matches; no manual region add/split/merge exists.
- `.github/workflows/deploy-pages.yml` — CI runs `test:bg` and `test:scale` only.

**Baseline rationale (SUGGESTION, assistant-set 2026-08-13):** the reference machine is a mid-range studio laptop rather than a workstation, so the slowest realistic user sets the bar; 4096×4096 RGBA (~67 MB ImageData) is the common max texture size a sprite sheet ships at; the contrast anchor uses the widely applied 4.5:1 / 3:1 pairing. Each is a threshold to argue with, not a measured fact.

**Sources:** https://principles.design/examples/don-norman-s-principles-of-design (six principles: visibility, feedback, constraints, mapping, consistency, affordance; sourced to *The Design of Everyday Things*) ; https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/ ; https://www.codeandweb.com/texturepacker/documentation

**Exclusions:** Norman's three levels of emotional design were considered and dropped at the owner's direction (2026-08-13) in favour of the principles above. No broad accessibility-standard claim — checks are scoped samples (one modal pattern, one contrast pass), not a complete applicable-criteria audit. Billing correctness beyond per-generation debit accuracy, and provider model quality, are out of scope.

**Falsification:** Falsified if users of the finished build still leave the browser to fix detections or produce importable metadata; if a keyboard-only operator cannot complete the corpus run; if the core path stops working signed-out and offline; if a hosted generation can be made to double-debit, leak a credential, or leave bytes at rest; or if two evaluators cannot agree on principle scores, which would mean the checklist, not the UI, needs rework.
