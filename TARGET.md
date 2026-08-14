# End-State Contract — Sprite Intelligent Segmenter

## Contract status

provisional — three blocking unknowns: the owner has not decided whether this branch may be published, no independent evaluator is staffed for any acceptance check, and the set of primary controls that outcome 4 is scored against is still unsigned. Build checks are all executable today.

## North star

A sprite artist or tools engineer opens the published tool, imports a sheet they brought themselves, corrects every mis-detection in-app, and exports engine-ready sprites plus a manifest — signed-out, offline, in one browser session. Opted-in generation routes through the hosted metered service, which never exposes a provider credential nor keeps their pixels.

## Authority and protected intent

- USER: enterprise-grade readiness; whole workflow in-browser; full feature coverage; Norman's design principles govern the interface; restrained game-dev visuals.
- USER (2026-08-13): production is a subscription token service; export is one engine-neutral JSON manifest; bytes transit-only; core works signed-out offline; account gates generation; local dev keeps the env-key path.
- USER (`AGENTS.md:111-119`): regeneration non-destructive; generation separate from export/downscale; prompts asset-agnostic; alternatives model protected.
- SUGGESTION (assistant, delegated): reference machine = 4-core x86 laptop, 16 GB RAM, current Chrome; largest sheet = 4096×4096 RGBA; anchor = 4.5:1 text, 3:1 large text and control boundaries.
- LOCAL: five build cycles produced 268 passing tests at `a5ac19d`, none of which observe the published artifact, and all of whose inputs the builder authored.

## Must-pass outcomes

1. **Delivered and credential-free.** The artifact users open is the build under test; it carries no credential input; the core path runs signed-out and offline; and the metered service holds its debit, refund and retention invariants.
2. **Round-trip completeness on inputs we did not author.** Every sheet in a corpus that includes real third-party art reaches a schema-valid, self-consistent archive using only in-app corrections.
3. **Operable in the browser.** All state changes undo and redo; the whole task runs keyboard-only; and the real worker path on the reference sheet stays inside the task budget measured in a browser.
4. **Principled interface, checked by machine where a machine can check it.** Every primary control satisfies Norman's six principles; one token system governs all UI; contrast is verified by an executed test, not a written table.

## Evidence map

| Reference | Tier / lane / mode | Transferable lesson | Non-transfer | Date | Confidence |
|---|---|---|---|---|---|
| W3C ARIA APG — Dialog (Modal) and Radio Group | Authoritative, official | Modal contains Tab, Escape closes, focus returns; a radiogroup owns arrow keys and one tab stop | Not perf, not visual style | 2026-08-13 | High |
| TexturePacker export docs | First-party vendor doc; atlas formats | A finished pipeline ships image plus metadata, and an importer needs frame, trim triple and pivot | Bin-packing choice, engine presets | 2026-08-13 | Med |
| Norman's Principles of Design (principles.design) | Secondary compilation of *Design of Everyday Things* | Six principles, checkable per control | No thresholds, no style | 2026-08-13 | Med |
| Inspected project source | LOCAL; read at frozen commit `a5ac19d` | Delivery gap and self-authored evidence are the two live defects; see artifact manifest | Describes today, not the target | 2026-08-14 | High |

## Acceptance matrix

| Priority | Outcome | Build check (self-verifiable, runnable today) | Acceptance check, evaluator, staffing | Pass | Boundary | Fail | Provenance | Feasibility / cost |
|---|---|---|---|---|---|---|---|---|
| P0 | 1. Delivered and credential-free | `npm run build:pages`, then CI's credential grep over `dist/**`; `npm test` service + durability suites (67 tests) covering one-debit-under-retry, refund on failure, ledger survives restart, no image bytes in the ledger file | Fetch the published URL; inspect DOM, network and storage; force 401/quota/429/timeout; load the core path with the network disabled. Evaluator: owner (SCHEDULED) for the deployed-build inspection; independent security reviewer (UNSTAFFED) for the adversarial pass | Published URL serves this branch; no credential input in the served DOM; core import→detect→correct→export completes with the network disabled; no provider credential reachable client-side; one debit per generation under retry | Published, credential-free, but the metered path is unreachable because the service is not yet hosted | Published build differs from the build under test, any credential input served, core path requires an account, or a retry double-debits | USER 2026-08-13; LOCAL `main:index.html:177`, `.github/workflows/deploy-pages.yml:5` | Feasible; medium |
| P0 | 2. Round-trip on inputs we did not author | `npm test` corpus suite over the 11 builder-authored fixtures, each ending in a `tools/reference-adapter.mjs` subprocess at exit 0, extended so the adapter decodes `atlas.png` and compares each frame's sub-rectangle against its standalone PNG | Same pipeline over ≥3 sheets the builder did not author, including one AI-generated and one hand-drawn with outline and shadow. Oracle: each sheet's own source of truth — the frame count and layout declared by whoever made it — never this detector's output. Evaluator: tools engineer importing one export into a named engine (UNSTAFFED) | Every corpus sheet, builder-authored and third-party, reaches a schema-valid archive whose atlas pixels match its frames, using only in-app corrections | One third-party sheet needs a correction the UI cannot express, and the gap is named | Any sheet uncorrectable in-app, atlas pixels disagree with frames, or the third-party corpus is absent | USER; TexturePacker SOURCE; LOCAL `tools/reference-adapter.mjs:154-186`, `tools/make-fixtures.mjs` | Feasible; large |
| P0 | 3. Operable in the browser | `npm test` (268 tests): command inverses restore identical bitmaps, jsdom suites for modal and grid keyboard maps, headless budgets on the 4096² sheet | Browser trace through the real worker on the 4096² sheet with a `longtask` PerformanceObserver, plus a keyboard-only walkthrough import→edit→undo/redo→viewer→export. Evaluator: QA engineer (UNSTAFFED); owner (SCHEDULED) for the keyboard walkthrough | No `longtask` over 50 ms in the browser during a full import; undo and redo restore identical pixels; the walkthrough completes with no pointer input | One long task between 50 and 80 ms, or one action requiring the pointer where a documented key exists | Any step needs the pointer, undo loses pixels, or the browser trace shows repeated tasks over 80 ms | W3C APG SOURCE; baseline SUGGESTION; LOCAL `test/budgets.test.ts:11-30` | Feasible; medium |
| P1 | 4. Principled interface | Executed contrast test parsing `styles/tokens.css` and the rendered DOM, covering opacity composites and all three preview surfaces; token audit; a jsdom test for the zoom radiogroup's arrow keys and single tab stop | Two evaluators independently score every control on the signed primary-control list against the six principles; five unmoderated first-run sessions. Evaluator: design owner plus one independent scorer (UNSTAFFED); five first-run users (UNSTAFFED) | Contrast test passes for every shipped pair in both themes; no primary control fails a principle; ≥4 of 5 participants export unaided | One secondary control fails one principle, or 3 of 5 participants succeed | Any primary control fails, the contrast test is absent or failing, or ≤2 of 5 succeed | USER; Norman SOURCE; anchor SUGGESTION; LOCAL `src/ui/panels/WorkspacePanel.tsx:394` | Feasible; medium |

**Binding thresholds.** Contrast binds first: composited card text measures 2.86:1 in light theme today against a 4.5:1 anchor. The browser `longtask` limit binds second and is unmeasured; the headless subset uses 45% of it and excludes decode, both canvas bridges, cropping and preview raster.

## Anti-goals

- Never overwrite `SpriteData.canvas`; never require an account, network, or provider for core detect/slice/export; never fold generation upscale into export scaling.
- No server-side asset persistence, no telemetry beyond metering, no browser-held provider key, no taste-only redesign.
- No superseded implementation left where a test can still satisfy a criterion against it, and no builder-authored corpus presented as real-world evidence.

## Unknowns and assumptions

- UNKNOWN (**blocking**): may this branch be published to the live URL? Outcome 1 cannot be judged until the artifact under test is the artifact served.
- UNKNOWN (**blocking**): which controls count as primary for outcome 4. The graded party currently supplies that list, so the owner signs it before scoring.
- UNKNOWN (**blocking**): who staffs the independent evaluators, and by when. Every acceptance check above is unstaffed or owner-only.
- UNKNOWN (**non-blocking**): per-generation token-cost model; whether a saveable project file is in scope.
- ASSUMPTION (INFERENCE): single-operator desktop browser; no multi-user editing.

## Research appendix

**Capability:** P1 — browsing and local artifact inspection available.

**Artifact manifest** — repo `Sprite_Intelligent_Segmenter`, branch `react-migration`, commit `a5ac19d`, one untracked settings file at inspection:

- `.github/workflows/deploy-pages.yml:5` — deploys on push to `main`; all five build cycles live on `react-migration`.
- `main:index.html:177` — the published branch still serves `<input type="password" id="apiKeyInput">`.
- `.github/workflows/deploy-pages.yml:38-40` — CI runs `npm test`, then `test:bg` and `test:scale`, which exercise the superseded `src/processors/` tree, including the per-channel-median sampling defect already fixed in `src/core/processors/bgRemover.ts`.
- `src/app.ts`, `src/main.ts`, `src/exporter.ts`, `src/processors/` — superseded pre-migration implementation, still present.
- `tools/reference-adapter.mjs:154-186` — compares each frame's declared size against the standalone PNG's header; never decodes `atlas.png`, so wrong pixels in a right rectangle exit 0.
- `tools/make-fixtures.mjs` — all 11 corpus sheets are builder-generated flat-colour discs and rectangles; no third-party or AI-generated sheet exists.
- `src/ui/panels/WorkspacePanel.tsx:394` — `role="radiogroup"` with three `role="radio"` children, no arrow-key handler and no roving tabindex.
- `test/budgets.test.ts:11-30` — states in its own header that it is the headless subset and excludes decode, both `OffscreenCanvas` bridges, cropping, preview raster, and `analyze().cancel()`.

**Oracle note.** Outcome 2's oracle for builder-authored fixtures is the generator's declared layout, which shares an author with the code and can only demonstrate the mechanism. Only the third-party sheets, whose ground truth comes from whoever drew them, can establish real-world correctness.

**Sources:** https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/ ; https://www.w3.org/WAI/ARIA/apg/patterns/radio/ ; https://www.codeandweb.com/texturepacker/documentation ; https://principles.design/examples/don-norman-s-principles-of-design

**Exclusions:** No broad accessibility-standard claim — the checks above are two named interaction patterns and one contrast pass, not a complete applicable-criteria audit. Billing correctness beyond per-generation debit accuracy, and provider model quality, remain out of scope.

**Falsification:** Falsified if a user of the published build leaves the browser to fix a detection or to produce importable metadata; if a keyboard-only operator cannot complete the walkthrough; if a third-party sheet proves uncorrectable in-app; if a hosted generation can be made to double-debit or leak a credential; or if two evaluators cannot agree on principle scores, which would mean the checklist needs rework rather than the UI.
