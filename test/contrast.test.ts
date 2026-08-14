/**
 * @vitest-environment jsdom
 *
 * Contrast, measured — TARGET.md outcome 4: *"contrast is verified by an
 * executed test, not a written table."*
 *
 * (The docblock above is why this file lives in the `node` project and still
 * has a document: the pair list has to come out of a rendered tree, and the
 * `dom` project's glob is `test/dom/**`.)
 *
 * What this replaces
 * ------------------
 * `styles/tokens.css` used to carry a 44-row table of ratios typed by hand. Its
 * arithmetic was right; its *coverage* was not. It listed one token against one
 * flat surface at a time, and every failure this file found on the day it was
 * written lived in the pairs it did not list — a colour composited through an
 * `opacity`, and anything drawn on one of the three user-selectable preview
 * surfaces. A written table cannot go stale loudly. This can.
 *
 * How it works
 * ------------
 *  1. `styles/tokens.css` and `styles/app.css` are parsed here. No colour, no
 *     opacity and no ratio is copied into this file: change a value in the
 *     stylesheet and this test re-measures it.
 *  2. The real `<App/>` is mounted and *driven* through its states — each of the
 *     three preview surfaces, the sprite viewer, the shortcuts dialog, the drop
 *     zone — so the tree measured is the tree the app renders.
 *  3. For every element in that tree the cascade is resolved from the parsed
 *     rules, and each paint is composited **outward through its real ancestors**
 *     — every background, every translucent wash, every group `opacity` — until
 *     the pixel is opaque. That composite is what gets measured. Compositing is
 *     the step the old table skipped, and it is where its failures were.
 *  4. States a static tree cannot be in are replayed: `:hover`, `:focus-visible`,
 *     `:focus-within`, `:active` are each forced on in their own pass, and the
 *     `data-*` attributes components set are stamped onto the elements they set
 *     them on. Every stamped attribute must appear in `src/ui/**`, so this file
 *     cannot invent a state the app does not have.
 *  5. Coverage is asserted, not assumed. Every dimming `opacity` in
 *     `styles/app.css` and every colour token in `styles/tokens.css` must be
 *     either exercised by a measured pair or named in an exemption list with a
 *     reason — and an exemption for something that no longer exists fails too.
 *     Adding a dimmed state without measuring it fails this file.
 *
 * The anchor (TARGET.md, SUGGESTION baseline), in both themes
 * ----------------------------------------------------------
 *   4.5:1 text · 3:1 large text, control boundaries and graphical indicators.
 *
 * Nothing this UI ships qualifies as WCAG large text — the largest type is 18 px
 * at weight 500 — and one of the assertions below proves it, so the 3:1
 * allowance is never quietly taken for prose.
 *
 * Where the anchor is not applied, and why. These are the only exemptions, and
 * each is enforced narrowly rather than trusted:
 *
 *  - **The edge of an inactive control.** WCAG 1.4.11 exempts inactive
 *    components. This project does not take that exemption for their *text* — a
 *    control that refuses to act must still say why, legibly — but it does take
 *    it for their edge, which is meant to recede and is never the only cue
 *    (dashed border, recessed plate, `not-allowed` cursor, printed reason).
 *    Detected from the DOM (`aria-disabled="true"` / `disabled`), never listed.
 *  - **A divider between two surfaces.** `--border-subtle` is decoration, not a
 *    control edge. Listed in `DECORATIVE_EDGES` — and the list is *proved*: a
 *    selector in it that matches an interactive element fails the suite.
 *  - **Two-tone overlay chrome.** Regions and their handles are drawn over the
 *    operator's own artwork, where no single colour can be guaranteed. They ship
 *    a light tone and a dark tone; the contract is that at least one clears 3:1
 *    against each preview surface — and the test refuses that rule for anything
 *    that does not actually paint two tones.
 *  - **The artwork itself** (`<canvas>`, `<img>`): the operator's pixels are not
 *    ours to hold to a ratio.
 *  - Everything else is in `EXEMPT_TOKENS` / `EXEMPT_OPACITY`, with its reason.
 *
 * Print the whole measured table with:
 *   CONTRAST_TABLE=1 npx vitest run --project node test/contrast.test.ts
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

// ────────────────────────────────────────────────────────────────────────────
// Colour — WCAG 2.x, computed here rather than imported from anywhere
// ────────────────────────────────────────────────────────────────────────────

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const TRANSPARENT: Rgba = { r: 0, g: 0, b: 0, a: 0 };

function parseColor(input: string): Rgba | null {
  const value = input.trim().toLowerCase();
  if (value === 'transparent') return TRANSPARENT;
  if (!value || value === 'currentcolor' || value === 'inherit' || value === 'none') return null;

  const hex = /^#([0-9a-f]{3,8})$/.exec(value);
  if (hex?.[1]) {
    const digits = hex[1];
    const byte = (part: string): number => parseInt(part.length === 1 ? part + part : part, 16);
    if (digits.length === 3 || digits.length === 4) {
      return {
        r: byte(digits[0] as string),
        g: byte(digits[1] as string),
        b: byte(digits[2] as string),
        a: digits.length === 4 ? byte(digits[3] as string) / 255 : 1,
      };
    }
    if (digits.length === 6 || digits.length === 8) {
      return {
        r: byte(digits.slice(0, 2)),
        g: byte(digits.slice(2, 4)),
        b: byte(digits.slice(4, 6)),
        a: digits.length === 8 ? byte(digits.slice(6, 8)) / 255 : 1,
      };
    }
    return null;
  }

  const fn = /^rgba?\(([^)]*)\)$/.exec(value);
  if (fn?.[1]) {
    const [channels, slashAlpha] = fn[1].split('/');
    const parts = (channels ?? '')
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const channel = (part: string): number =>
      part.endsWith('%') ? (Number.parseFloat(part) / 100) * 255 : Number.parseFloat(part);
    const alpha = slashAlpha ?? parts[3];
    return {
      r: channel(parts[0] as string),
      g: channel(parts[1] as string),
      b: channel(parts[2] as string),
      a:
        alpha === undefined
          ? 1
          : alpha.trim().endsWith('%')
            ? Number.parseFloat(alpha) / 100
            : Number.parseFloat(alpha),
    };
  }
  return null;
}

/** Source-over, exactly as a browser composites one paint onto the one beneath. */
function over(src: Rgba, dst: Rgba): Rgba {
  if (src.a >= 1) return src;
  const a = src.a + dst.a * (1 - src.a);
  if (a === 0) return TRANSPARENT;
  const mix = (s: number, d: number): number => (s * src.a + d * dst.a * (1 - src.a)) / a;
  return { r: mix(src.r, dst.r), g: mix(src.g, dst.g), b: mix(src.b, dst.b), a };
}

/** A group `opacity` is exactly this: the whole buffer's alpha, scaled. */
function fade(color: Rgba, factor: number): Rgba {
  return { ...color, a: color.a * factor };
}

function luminance(color: Rgba): number {
  const channel = (value: number): number => {
    const srgb = Math.min(255, Math.max(0, value)) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function contrast(a: Rgba, b: Rgba): number {
  const first = luminance(a);
  const second = luminance(b);
  const hi = Math.max(first, second);
  const lo = Math.min(first, second);
  return (hi + 0.05) / (lo + 0.05);
}

function hex(color: Rgba): string {
  const part = (value: number): string =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, '0');
  return `#${part(color.r)}${part(color.g)}${part(color.b)}`;
}

// ────────────────────────────────────────────────────────────────────────────
// CSS
// ────────────────────────────────────────────────────────────────────────────

interface CssRule {
  /** One comma-separated selector, on its own, so specificity is per-selector. */
  selector: string;
  specificity: number;
  order: number;
  decls: Map<string, string>;
  /** Classes the rightmost compound requires — a cheap pre-filter before `matches`. */
  keys: string[];
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitTopLevel(input: string, separator: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of input) {
    if (character === '(' || character === '[') depth += 1;
    if (character === ')' || character === ']') depth -= 1;
    if (character === separator && depth === 0) {
      out.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
}

function parseDeclarations(body: string): Map<string, string> {
  const decls = new Map<string, string>();
  for (const statement of splitTopLevel(body, ';')) {
    const colon = statement.indexOf(':');
    if (colon < 0) continue;
    const property = statement.slice(0, colon).trim().toLowerCase();
    const value = statement.slice(colon + 1).trim();
    if (property && value) decls.set(property, value);
  }
  return decls;
}

/** (a, b, c) folded into one number — enough to order a stylesheet this size. */
function specificityOf(selector: string): number {
  const cleaned = selector.replace(/:where\([^)]*\)/g, '').replace(/::[a-z-]+/g, '');
  const ids = (cleaned.match(/#[\w-]+/g) ?? []).length;
  const classes = (cleaned.match(/\.[\w-]+|\[[^\]]+\]|:[a-z-]+(\([^)]*\))?/g) ?? []).length;
  const types = (cleaned.match(/(^|[\s>+~])[a-z]+[\w-]*/g) ?? []).length;
  return ids * 10000 + classes * 100 + types;
}

/** Classes required by the rightmost compound; `[]` means "cannot pre-filter". */
function rightmostClasses(selector: string): string[] {
  const compounds = splitTopLevel(selector.replace(/\s*([>+~])\s*/g, ' '), ' ');
  const last = compounds[compounds.length - 1] ?? '';
  const bare = last.replace(/:(not|where|is)\([^)]*\)/g, '');
  return [...bare.matchAll(/\.([\w-]+)/g)].map((match) => match[1] as string);
}

interface ParsedSheet {
  rules: CssRule[];
  /** `@keyframes name` → stop → declarations. */
  keyframes: Map<string, Map<string, Map<string, string>>>;
}

function parseSheet(css: string): ParsedSheet {
  const rules: CssRule[] = [];
  const keyframes = new Map<string, Map<string, Map<string, string>>>();
  let order = 0;

  const walk = (source: string): void => {
    let index = 0;
    while (index < source.length) {
      const open = source.indexOf('{', index);
      if (open < 0) break;
      const prelude = source.slice(index, open).trim();
      let depth = 1;
      let cursor = open + 1;
      while (cursor < source.length && depth > 0) {
        if (source[cursor] === '{') depth += 1;
        else if (source[cursor] === '}') depth -= 1;
        cursor += 1;
      }
      const body = source.slice(open + 1, cursor - 1);
      index = cursor;

      if (prelude.startsWith('@keyframes')) {
        const name = prelude.slice('@keyframes'.length).trim();
        const stops = new Map<string, Map<string, string>>();
        let inner = 0;
        while (inner < body.length) {
          const stopOpen = body.indexOf('{', inner);
          if (stopOpen < 0) break;
          const stopClose = body.indexOf('}', stopOpen);
          stops.set(body.slice(inner, stopOpen).trim(), parseDeclarations(body.slice(stopOpen + 1, stopClose)));
          inner = stopClose + 1;
        }
        keyframes.set(name, stops);
        continue;
      }
      // A media query narrows *when* a rule applies, never what it paints; the
      // narrow/short overrides in this sheet only change geometry. Their
      // declarations are read at the same weight rather than dropped.
      if (prelude.startsWith('@')) {
        walk(body);
        continue;
      }
      const decls = parseDeclarations(body);
      for (const selector of splitTopLevel(prelude, ',')) {
        rules.push({
          selector,
          specificity: specificityOf(selector),
          order: (order += 1),
          decls,
          keys: rightmostClasses(selector),
        });
      }
    }
  };

  walk(stripComments(css));
  return { rules, keyframes };
}

// ────────────────────────────────────────────────────────────────────────────
// Tokens
// ────────────────────────────────────────────────────────────────────────────

type Theme = 'dark' | 'light';
const THEMES: readonly Theme[] = ['dark', 'light'];

/** Walk up from the working directory until the stylesheets are underfoot. */
function findRepoRoot(): string {
  let directory = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      statSync(resolve(directory, 'styles/tokens.css'));
      return directory;
    } catch {
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  throw new Error(`styles/tokens.css is not reachable from ${process.cwd()}`);
}

const REPO_ROOT = findRepoRoot();
const repoFile = (path: string): string => resolve(REPO_ROOT, path);
const TOKENS_CSS = readFileSync(repoFile('styles/tokens.css'), 'utf8');
const APP_CSS = readFileSync(repoFile('styles/app.css'), 'utf8');

const tokenSheet = parseSheet(TOKENS_CSS);
const appSheet = parseSheet(APP_CSS);

function tokenMap(theme: Theme): Map<string, string> {
  const map = new Map<string, string>();
  for (const rule of tokenSheet.rules) {
    const isRoot = rule.selector === ':root';
    const isLight = /\[data-theme=['"]light['"]\]/.test(rule.selector);
    if (!isRoot && !isLight) continue;
    if (isLight && theme !== 'light') continue;
    for (const [property, value] of rule.decls) if (property.startsWith('--')) map.set(property, value);
  }
  return map;
}

const TOKENS: Record<Theme, Map<string, string>> = { dark: tokenMap('dark'), light: tokenMap('light') };

function resolveVars(value: string, theme: Theme): string {
  let current = value;
  for (let pass = 0; pass < 8 && current.includes('var('); pass += 1) {
    current = current.replace(
      /var\(\s*(--[\w-]+)\s*(?:,([^)]*))?\)/g,
      (_match, name: string, fallback?: string) => TOKENS[theme].get(name) ?? (fallback ?? '').trim(),
    );
  }
  return current.trim();
}

/** `rgb(8 12 18 / 85%)` survives a shorthand; a naive whitespace split does not. */
const COLOR_IN_VALUE = /#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|\btransparent\b/g;

/** Every colour a `background` paints: one flat colour, or both cells of a gradient. */
function backgroundColors(value: string, theme: Theme): Rgba[] {
  const resolved = resolveVars(value, theme);
  if (!resolved || resolved === 'none' || resolved === 'transparent') return [];
  const found = [...resolved.matchAll(COLOR_IN_VALUE)]
    .map((match) => parseColor(match[0]))
    .filter((color): color is Rgba => color !== null);
  if (/gradient\(/.test(resolved)) return found;
  return found.slice(0, 1);
}

/** The colour a `border` / `outline` shorthand paints, if it paints one. */
function edgeColor(value: string, theme: Theme): Rgba | null {
  const resolved = resolveVars(value, theme);
  if (!resolved || resolved === 'none' || resolved === '0') return null;
  const match = COLOR_IN_VALUE.exec(resolved);
  COLOR_IN_VALUE.lastIndex = 0;
  return match ? parseColor(match[0]) : null;
}

// ────────────────────────────────────────────────────────────────────────────
// Cascade over the rendered tree
// ────────────────────────────────────────────────────────────────────────────

const FORCED_PSEUDOS = [':hover', ':focus-visible', ':focus-within', ':focus', ':active'] as const;
type Forced = (typeof FORCED_PSEUDOS)[number];
type Style = Map<string, string>;

interface Ctx {
  forced: ReadonlySet<Forced>;
  cache: Map<Element, Style>;
  theme: Theme;
}

/** Pseudo-elements are UA shadow parts; the ones that matter are curated below. */
const isPseudoElementRule = (selector: string): boolean => selector.includes('::');

interface Applicability {
  selector: string;
  /** The rule only paints while the element holds focus. */
  needsFocus: boolean;
}

function appliesUnder(selector: string, forced: ReadonlySet<Forced>): Applicability | null {
  let text = selector;
  let needsFocus = false;
  for (const pseudo of FORCED_PSEUDOS) {
    if (!text.includes(pseudo)) continue;
    if (!forced.has(pseudo)) return null;
    if (pseudo === ':focus' || pseudo === ':focus-visible') needsFocus = true;
    text = text.split(pseudo).join('');
  }
  return { selector: text, needsFocus };
}

/** Every edge shorthand this sheet uses, folded onto the longhand it sets. */
const EDGE_SHORTHANDS: Record<string, string> = {
  border: 'border-color',
  'border-block': 'border-block-color',
  'border-block-end': 'border-block-end-color',
  'border-block-start': 'border-block-start-color',
  'border-inline': 'border-inline-color',
  'border-inline-end': 'border-inline-end-color',
  'border-inline-start': 'border-inline-start-color',
  outline: 'outline-color',
};

const EDGE_PROPERTY = /^(border|outline)(-[a-z-]+)?-color$/;

const problems = new Set<string>();
/** Selectors that matched something during the walk — the coverage evidence. */
const liveSelectors = new Set<string>();

function safeMatches(element: Element, selector: string): boolean {
  try {
    return element.matches(selector);
  } catch {
    problems.add(`jsdom cannot evaluate the selector ${selector}`);
    return false;
  }
}

function cascade(element: Element, ctx: Ctx): Style {
  const cached = ctx.cache.get(element);
  if (cached) return cached;
  const matched: CssRule[] = [];
  for (const rule of appSheet.rules) {
    if (isPseudoElementRule(rule.selector)) continue;
    if (rule.keys.length > 0 && !rule.keys.every((key) => element.classList.contains(key))) continue;
    const applicable = appliesUnder(rule.selector, ctx.forced);
    if (applicable === null) continue;
    // A focus ring can only be painted on something Tab can land on. Without
    // this, every `<div>` in the tree would grow one and the ring would be
    // measured against backdrops it can never appear on.
    if (applicable.needsFocus && !safeMatches(element, KEYBOARD_FOCUSABLE)) continue;
    if (!safeMatches(element, applicable.selector)) continue;
    matched.push(rule);
    liveSelectors.add(rule.selector);
  }
  matched.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
  const style: Style = new Map();
  const apply = (property: string, value: string): void => {
    style.set(property, value);
    // A `border` shorthand *resets* the colour a longhand set earlier, and a
    // longhand overrides a shorthand that came before it. Without folding both
    // into one property the test sees two edges where the browser paints one —
    // and a two-tone rule would pass on a tone that is not on screen.
    const longhand = EDGE_SHORTHANDS[property];
    if (longhand) style.set(longhand, value);
  };
  for (const rule of matched) for (const [property, value] of rule.decls) apply(property, value);
  // The app only ever sets geometry inline, but a colour arriving that way must
  // not be invisible to this test.
  const inline = element.getAttribute('style');
  if (inline) for (const [property, value] of parseDeclarations(inline)) apply(property, value);
  ctx.cache.set(element, style);
  return style;
}

function inherited(element: Element, property: string, ctx: Ctx): string | undefined {
  let node: Element | null = element;
  while (node) {
    const value = cascade(node, ctx).get(property);
    if (value !== undefined) return value;
    node = node.parentElement;
  }
  return undefined;
}

function backgroundsOf(style: Style, theme: Theme): Rgba[] {
  const raw = style.get('background-color') ?? style.get('background');
  if (raw === undefined) return [];
  const colors = backgroundColors(raw, theme);
  // A token composited into a measurement counts as measured, wherever in the
  // stack it sat. Recording it here is what stops a surface from going unchecked.
  if (colors.length > 0) for (const token of tokensIn(raw)) usedTokens.add(token);
  return colors;
}

function opacityOf(style: Style, theme: Theme): number {
  const raw = style.get('opacity');
  if (raw === undefined) return 1;
  const value = Number.parseFloat(resolveVars(raw, theme));
  return Number.isFinite(value) ? value : 1;
}

/**
 * Composite a paint outward through the tree it is really drawn in: over each
 * ancestor's background, faded by each ancestor's `opacity`, until the pixel is
 * opaque. Returns more than one colour where a backdrop is a two-cell checker.
 */
function compositeOutward(paint: Rgba, from: Element | null, includeOwnBackground: boolean, ctx: Ctx): Rgba[] {
  let layers: Rgba[] = [paint];
  let node: Element | null = from;
  let first = true;
  while (node) {
    const style = cascade(node, ctx);
    if (!first || includeOwnBackground) {
      const backgrounds = backgroundsOf(style, ctx.theme);
      if (backgrounds.length > 0) {
        const next: Rgba[] = [];
        for (const layer of layers) for (const background of backgrounds) next.push(over(layer, background));
        layers = next;
      }
    }
    const opacity = opacityOf(style, ctx.theme);
    if (opacity < 1) layers = layers.map((layer) => fade(layer, opacity));
    first = false;
    node = node.parentElement;
  }
  const base = parseColor(resolveVars('var(--surface-base)', ctx.theme)) ?? { r: 0, g: 0, b: 0, a: 1 };
  return layers.map((layer) => (layer.a >= 0.999 ? layer : over(layer, base)));
}

// ────────────────────────────────────────────────────────────────────────────
// Policy
// ────────────────────────────────────────────────────────────────────────────

/**
 * Edges that separate two surfaces rather than bound a control. The list is
 * proved, not trusted: a selector here that matches something interactive fails
 * the suite, so it cannot be used to hide a control with no visible edge.
 */
const DECORATIVE_EDGES = [
  '.app-header',
  '.panel',
  '.statusbar',
  '.options__group',
  '.canvas-scroll',
  '.ref-card',
  '.viewer__head',
  '.field__note',
  '.sprite-grid__row',
] as const;

/** Chrome drawn over the operator's artwork; ships a light tone and a dark one. */
const TWO_TONE = ['.region', '.region__handle'] as const;

/** Fills that carry information rather than decorate a container. */
const INFORMATIVE_FILLS = ['.statusbar__dot', '.progress__fill', '.switch__thumb'] as const;

/**
 * A control: something the operator acts on, whose *edge* has to say where it
 * is. `[tabindex="-1"]` is deliberately not in here — it marks a programmatic
 * focus target (react-aria puts it on the dialog container), not a control.
 */
const INTERACTIVE =
  'a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"]),[role="button"],[role="radio"],[role="switch"],[role="checkbox"],[role="slider"],[contenteditable]';

/** What Tab can land on — the only things that can show a focus ring. */
const KEYBOARD_FOCUSABLE =
  'a[href],button:not([tabindex="-1"]),input:not([tabindex="-1"]),select:not([tabindex="-1"]),textarea:not([tabindex="-1"]),[tabindex="0"]';

const EXEMPT_TOKENS: Record<string, string> = {
  '--border-subtle':
    'a divider between two surfaces, never a control edge — proved by DECORATIVE_EDGES, which fails if one of its selectors lands on something interactive',
  '--grid-line':
    'the pixel grid: an aria-hidden alignment aid drawn over arbitrary artwork above 4× zoom, redundant with the artboard outline and the region chrome. No single translucent tone can clear 3:1 against both black and white artwork, and this one is not what says where a pixel is — the region chrome and the artboard outline are',
};

const EXEMPT_OPACITY: Record<string, string> = {
  '.field__range:disabled':
    'the track and grip of an inactive control (WCAG 1.4.11 exception). The value it sets is printed beside it as text, at full contrast, and that text is measured',
  ".dropzone[aria-disabled='true'] .dropzone__icon":
    'the affordance glyph of an inactive control; the label and the reason beside it stay at full contrast and are measured',
  '.sprite-card:not([data-selected]) .sprite-card__canvas':
    "the operator's own artwork, which is not ours to hold to a ratio",
  '.sprite-card:not([data-selected]):hover .sprite-card__canvas': 'the same artwork, hover state',
};

/** An attribute stamped onto the tree to replay a state a component sets itself. */
interface StateFixture {
  selector: string;
  attribute: string;
  value: string;
  /** Proof the app really sets it: this string must appear somewhere in `src/ui`. */
  evidence: string;
}

/** One round is stamped, captured, and unstamped before the next. */
const STATE_ROUNDS: { name: string; fixtures: StateFixture[] }[] = [
  {
    name: 'a run going, options changed since it, a region marked and being edited',
    fixtures: [
      { selector: '.canvas-frame', attribute: 'data-stale', value: 'true', evidence: 'data-stale' },
      { selector: '.canvas-frame', attribute: 'data-fine-checker', value: 'true', evidence: 'data-fine-checker' },
      { selector: '.region', attribute: 'data-marked', value: 'true', evidence: 'data-marked' },
      { selector: '.region', attribute: 'data-editing', value: 'true', evidence: 'data-editing' },
      { selector: '.region', attribute: 'data-labelled', value: 'true', evidence: 'data-labelled' },
      { selector: '.statusbar', attribute: 'data-status', value: 'running', evidence: 'data-status' },
      { selector: '.btn', attribute: 'data-attention', value: 'true', evidence: 'data-attention' },
      { selector: '.btn--sm', attribute: 'data-pressed', value: 'true', evidence: 'data-pressed' },
      { selector: '.field', attribute: 'data-disabled', value: 'true', evidence: 'data-disabled' },
      { selector: '.switch', attribute: 'aria-disabled', value: 'true', evidence: 'aria-disabled' },
    ],
  },
  {
    name: 'a run that finished',
    fixtures: [{ selector: '.statusbar', attribute: 'data-status', value: 'done', evidence: 'data-status' }],
  },
  {
    name: 'a run that failed',
    fixtures: [
      { selector: '.statusbar', attribute: 'data-status', value: 'error', evidence: 'data-status' },
      { selector: '.notice', attribute: 'class', value: 'notice notice--danger', evidence: 'notice--danger' },
    ],
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Measurement
// ────────────────────────────────────────────────────────────────────────────

type PairKind = 'text' | 'boundary' | 'graphic' | 'two-tone';

interface Pair {
  id: string;
  kind: PairKind;
  theme: Theme;
  state: string;
  fg: string;
  bg: string;
  ratio: number;
  min: number;
  tokens: string[];
}

const measured: Pair[] = [];
const usedTokens = new Set<string>();
const largeText = new Set<string>();

function record(pair: Pair): void {
  measured.push(pair);
  for (const token of pair.tokens) usedTokens.add(token);
}

function tokensIn(value: string): string[] {
  return [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1] as string);
}

function describeElement(element: Element): string {
  const classes = [...element.classList].slice(0, 3).join('.');
  const marks: string[] = [];
  for (const attribute of element.getAttributeNames()) {
    if (attribute.startsWith('data-') && !attribute.endsWith('-id')) marks.push(`[${attribute}]`);
    if (attribute === 'aria-disabled' || attribute === 'aria-checked' || attribute === 'aria-pressed') {
      marks.push(`[${attribute}=${element.getAttribute(attribute)}]`);
    }
  }
  return `${element.tagName.toLowerCase()}${classes ? `.${classes}` : ''}${marks.join('')}`;
}

function isInactive(element: Element): boolean {
  let node: Element | null = element;
  while (node) {
    if (node.getAttribute('aria-disabled') === 'true') return true;
    if (node.hasAttribute('disabled')) return true;
    node = node.parentElement;
  }
  return false;
}

function hasOwnText(element: Element): boolean {
  for (const child of element.childNodes) {
    if (child.nodeType === 3 && (child.textContent ?? '').trim().length > 0) return true;
  }
  return false;
}

const SKIP_TAGS = new Set([
  'script',
  'style',
  'option',
  'canvas',
  'img',
  'br',
  'head',
  'title',
  'meta',
  'link',
  'path',
  'rect',
  'circle',
]);

function lengthPx(raw: string | undefined, theme: Theme, fallback: number): number {
  if (!raw) return fallback;
  const resolved = resolveVars(raw, theme);
  if (resolved.endsWith('rem')) return Number.parseFloat(resolved) * 16;
  if (resolved.endsWith('px')) return Number.parseFloat(resolved);
  return fallback;
}

/** WCAG large text: ≥24 px, or ≥18.66 px at weight ≥700. */
function isLargeText(element: Element, ctx: Ctx): boolean {
  const size = lengthPx(inherited(element, 'font-size', ctx), ctx.theme, 16);
  const weight = Number.parseFloat(resolveVars(inherited(element, 'font-weight', ctx) ?? '400', ctx.theme));
  return size >= 24 || (size >= 18.66 && (Number.isFinite(weight) ? weight : 400) >= 700);
}

/** Nothing painted at zero alpha is a contrast failure; it is not on screen. */
function isInvisible(element: Element, ctx: Ctx): boolean {
  let node: Element | null = element;
  while (node) {
    if (opacityOf(cascade(node, ctx), ctx.theme) === 0) return true;
    node = node.parentElement;
  }
  return false;
}

function measureElement(element: Element, ctx: Ctx, state: string): void {
  const tag = element.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) return;
  if (element.closest('.visually-hidden')) return;
  if (isInvisible(element, ctx)) return;

  const style = cascade(element, ctx);
  const label = describeElement(element);
  const twoTone = TWO_TONE.some((selector) => safeMatches(element, selector));

  // ── Text ────────────────────────────────────────────────────────────────
  if (hasOwnText(element)) {
    const raw = inherited(element, 'color', ctx);
    const colour = raw ? parseColor(resolveVars(raw, ctx.theme)) : null;
    if (colour) {
      const large = isLargeText(element, ctx);
      if (large) largeText.add(label);
      for (const backdrop of compositeOutward(TRANSPARENT, element, true, ctx)) {
        for (const front of compositeOutward(colour, element, true, ctx)) {
          record({
            id: `${label} · text`,
            kind: 'text',
            theme: ctx.theme,
            state,
            fg: hex(front),
            bg: hex(backdrop),
            ratio: contrast(front, backdrop),
            min: large ? 3 : 4.5,
            tokens: tokensIn(raw ?? ''),
          });
        }
      }
    }
  }

  // ── An icon painted with `currentColor` ─────────────────────────────────
  if (tag === 'svg' && !isInactive(element)) {
    const raw = inherited(element, 'color', ctx);
    const colour = raw ? parseColor(resolveVars(raw, ctx.theme)) : null;
    if (colour) {
      for (const backdrop of compositeOutward(TRANSPARENT, element.parentElement, true, ctx)) {
        for (const front of compositeOutward(colour, element, false, ctx)) {
          record({
            id: `${label} · icon`,
            kind: 'graphic',
            theme: ctx.theme,
            state,
            fg: hex(front),
            bg: hex(backdrop),
            ratio: contrast(front, backdrop),
            min: 3,
            tokens: tokensIn(raw ?? ''),
          });
        }
      }
    }
  }

  // ── A fill that carries information ─────────────────────────────────────
  if (INFORMATIVE_FILLS.some((selector) => safeMatches(element, selector))) {
    const raw = style.get('background') ?? style.get('background-color');
    for (const fill of raw ? backgroundColors(raw, ctx.theme) : []) {
      for (const backdrop of compositeOutward(TRANSPARENT, element.parentElement, true, ctx)) {
        for (const front of compositeOutward(fill, element, false, ctx)) {
          record({
            id: `${label} · fill`,
            kind: 'graphic',
            theme: ctx.theme,
            state,
            fg: hex(front),
            bg: hex(backdrop),
            ratio: contrast(front, backdrop),
            min: 3,
            tokens: tokensIn(raw ?? ''),
          });
        }
      }
    }
  }

  // ── Edges ───────────────────────────────────────────────────────────────
  const edges: { property: string; colour: Rgba; raw: string }[] = [];
  for (const [property, value] of style) {
    if (!EDGE_PROPERTY.test(property)) continue;
    const colour = edgeColor(value, ctx.theme);
    if (colour && colour.a > 0) edges.push({ property, colour, raw: value });
  }

  if (twoTone) {
    const tones = edges.map((edge) => ({ colour: edge.colour, raw: edge.raw }));
    const fill = style.get('background') ?? style.get('background-color');
    if (fill) for (const colour of backgroundColors(fill, ctx.theme)) tones.push({ colour, raw: fill });
    if (tones.length < 2) problems.add(`${label} claims the two-tone rule but paints ${tones.length} tone(s)`);
    for (const backdrop of compositeOutward(TRANSPARENT, element.parentElement, true, ctx)) {
      let best = 0;
      let bestFront = TRANSPARENT;
      const allTokens: string[] = [];
      for (const tone of tones) {
        allTokens.push(...tokensIn(tone.raw));
        for (const front of compositeOutward(tone.colour, element, false, ctx)) {
          const ratio = contrast(front, backdrop);
          if (ratio > best) {
            best = ratio;
            bestFront = front;
          }
        }
      }
      record({
        id: `${label} · best of ${tones.length} tones`,
        kind: 'two-tone',
        theme: ctx.theme,
        state,
        fg: hex(bestFront),
        bg: hex(backdrop),
        ratio: best,
        min: 3,
        tokens: allTokens,
      });
    }
    return;
  }

  if (edges.length === 0) return;
  const decorative = DECORATIVE_EDGES.some((selector) => safeMatches(element, selector));
  if (decorative) {
    if (safeMatches(element, INTERACTIVE)) {
      problems.add(`${label} is listed in DECORATIVE_EDGES but is an interactive control`);
    }
    return;
  }
  if (isInactive(element)) return;

  // An edge is one way to see where something is, not the only one. A *control*
  // is held to its edge, because that is what says "this is the thing you act
  // on". A plain surface — a dialog over its scrim, say — is delimited if its
  // own fill separates it from what is behind it, and this takes the better of
  // the two rather than demanding both.
  const control = safeMatches(element, INTERACTIVE);
  const ownFill = control ? [] : backgroundsOf(style, ctx.theme);
  for (const edge of edges) {
    for (const backdrop of compositeOutward(TRANSPARENT, element.parentElement, true, ctx)) {
      const candidates = [
        ...compositeOutward(edge.colour, element, true, ctx).map((front) => ({ front, how: edge.property })),
        ...ownFill.flatMap((fill) =>
          compositeOutward(fill, element, false, ctx).map((front) => ({ front, how: 'own fill' })),
        ),
      ];
      let best = { ratio: 0, front: TRANSPARENT, how: edge.property };
      for (const candidate of candidates) {
        const ratio = contrast(candidate.front, backdrop);
        if (ratio > best.ratio) best = { ratio, front: candidate.front, how: candidate.how };
      }
      record({
        id: `${label} · ${best.how}`,
        kind: 'boundary',
        theme: ctx.theme,
        state,
        fg: hex(best.front),
        bg: hex(backdrop),
        ratio: best.ratio,
        min: 3,
        tokens: tokensIn(edge.raw),
      });
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Curated pairs a rendered tree cannot hand back
// ────────────────────────────────────────────────────────────────────────────

/**
 * Three things no DOM walk can reach: the UA's own shadow parts inside
 * `<input type="range">`, the dimmest frame of an animation, and the separation
 * between the two cells of one checkerboard. Each reads its numbers back out of
 * the parsed stylesheets and throws if the rule it names has gone, so none of
 * them can quietly drift from what ships.
 */
function measureExtras(theme: Theme): void {
  const declared = (selector: string, property: string): string => {
    const rule = appSheet.rules.find((candidate) => candidate.selector === selector);
    if (!rule) throw new Error(`no rule for ${selector} — a curated pair in contrast.test.ts is stale`);
    const found = rule.decls.get(property);
    if (!found) throw new Error(`${selector} no longer declares ${property}`);
    return found;
  };
  const colourOf = (raw: string): Rgba => {
    const parsed = edgeColor(raw, theme) ?? parseColor(resolveVars(raw, theme));
    if (!parsed) throw new Error(`no colour in ${raw}`);
    return parsed;
  };
  const token = (name: string): Rgba => {
    const parsed = parseColor(resolveVars(`var(${name})`, theme));
    if (!parsed) throw new Error(`token ${name} is not a colour`);
    return parsed;
  };
  const add = (id: string, kind: PairKind, fg: Rgba, bg: Rgba, min: number, tokens: string[]): void => {
    record({ id, kind, theme, state: 'curated', fg: hex(fg), bg: hex(bg), ratio: contrast(fg, bg), min, tokens });
  };

  const panel = token('--surface-raised');

  // The slider's grip and track are painted by the UA into a shadow tree.
  add(
    'slider grip on its own track',
    'graphic',
    colourOf(declared('.field__range::-webkit-slider-thumb', 'background')),
    colourOf(declared('.field__range::-webkit-slider-runnable-track', 'background')),
    3,
    ['--text-primary', '--surface-sunken'],
  );
  add(
    'slider track edge on the panel',
    'boundary',
    colourOf(declared('.field__range::-webkit-slider-runnable-track', 'border')),
    panel,
    3,
    ['--border-strong', '--surface-raised'],
  );

  // The running status dot pulses. The dimmest frame is the one that has to be
  // legible, and it is the frame no static tree ever shows.
  const dimmest = Number.parseFloat(appSheet.keyframes.get('pulse')?.get('from')?.get('opacity') ?? '1');
  add(
    `running status dot at its dimmest pulse frame (opacity ${dimmest})`,
    'graphic',
    over(fade(token('--accent'), dimmest), panel),
    panel,
    3,
    ['--accent', '--surface-raised'],
  );

  // The checker exists to answer one question — transparent, or background the
  // remover missed? It can only answer it if its own two cells are
  // distinguishable. It carries no text, so 4.5 and 3 do not apply; the project
  // anchor is 1.8:1, against Aseprite's default pair at roughly 1.6–2:1.
  add('checker cell a on checker cell b', 'graphic', token('--preview-checker-a'), token('--preview-checker-b'), 1.8, [
    '--preview-checker-a',
    '--preview-checker-b',
  ]);
}

// ────────────────────────────────────────────────────────────────────────────
// The app, driven through its states
// ────────────────────────────────────────────────────────────────────────────

async function collectSnapshots(): Promise<{ name: string; document: Document }[]> {
  const globals = globalThis as unknown as Record<string, unknown>;
  globals['IS_REACT_ACT_ENVIRONMENT'] = true;
  globals['ResizeObserver'] = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  // jsdom has no layout and no 2D context. Neither is a claim of this file: it
  // measures declared colour, not painted pixels.
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
  for (const property of ['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight'] as const) {
    Object.defineProperty(HTMLElement.prototype, property, { configurable: true, get: () => 640 });
  }

  const { createElement, act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App } = await import('../src/ui/App');
  const { store, createInitialState } = await import('../src/state/store');
  const { makeSprite } = await import('./support/harness');

  // Four cards that between them show every card state the grid ships: in the
  // export and out of it, and a sprite with only one alternative, whose stepper
  // is therefore disabled — which is the only way `.stepper__btn[aria-disabled]`
  // reaches the tree.
  const sprites = [
    makeSprite(0, { alternatives: 2 }),
    makeSprite(1, { alternatives: 2, selected: false }),
    makeSprite(2, { alternatives: 1 }),
    makeSprite(3, { alternatives: 1, selected: false }),
  ];
  store.replace({
    ...createInitialState(),
    source: {
      name: 'hero_sheet.png',
      width: 256,
      height: 256,
      hash: 'a'.repeat(64),
      bitmap: { width: 256, height: 256, close: () => {} } as unknown as ImageBitmap,
    },
    sprites,
    focusedSpriteId: sprites[0]?.id ?? null,
  });

  document.documentElement.setAttribute('data-theme', 'dark');
  const container = document.createElement('div');
  container.id = 'root';
  document.body.append(container);
  const reactRoot = createRoot(container);

  const settle = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  };
  await act(async () => {
    reactRoot.render(createElement(App));
  });
  await settle();

  const click = async (selector: string): Promise<void> => {
    const target = document.querySelector<HTMLElement>(selector);
    if (!target) throw new Error(`nothing matches ${selector} — this file is driving a UI that changed`);
    await act(async () => {
      target.click();
    });
    await settle();
  };
  const press = async (key: string, target: EventTarget = document): Promise<void> => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
    await settle();
  };

  const snapshots: { name: string; document: Document }[] = [];
  const capture = (name: string): void => {
    snapshots.push({ name, document: document.cloneNode(true) as Document });
  };

  capture('checker preview surface');
  await click('.surface-picker__option[data-surface="dark"]');
  capture('dark preview surface');
  await click('.surface-picker__option[data-surface="light"]');
  capture('light preview surface');
  await click('.surface-picker__option[data-surface="checker"]');

  for (const round of STATE_ROUNDS) {
    const restore: { element: Element; attribute: string; previous: string | null }[] = [];
    for (const fixture of round.fixtures) {
      const element = document.querySelector(fixture.selector);
      if (!element) continue;
      restore.push({ element, attribute: fixture.attribute, previous: element.getAttribute(fixture.attribute) });
      element.setAttribute(fixture.attribute, fixture.value);
    }
    capture(round.name);
    for (const entry of restore) {
      if (entry.previous === null) entry.element.removeAttribute(entry.attribute);
      else entry.element.setAttribute(entry.attribute, entry.previous);
    }
  }

  await click('.sprite-card__preview');
  capture('sprite viewer open');
  await press('Escape');

  await press('?', window);
  capture('shortcuts dialog open');
  await press('Escape');

  await click('.app-header__actions .btn:nth-child(3)');
  capture('drop zone');
  document.querySelector('.dropzone')?.setAttribute('aria-disabled', 'true');
  capture('drop zone while a run is already going');

  await act(async () => {
    reactRoot.unmount();
  });
  container.remove();
  return snapshots;
}

// ────────────────────────────────────────────────────────────────────────────
// Suite
// ────────────────────────────────────────────────────────────────────────────

function failures(kind: PairKind): string {
  const seen = new Set<string>();
  return measured
    .filter((pair) => pair.kind === kind && pair.ratio < pair.min - 1e-9)
    .map(
      (pair) =>
        `${pair.theme.padEnd(5)} ${pair.ratio.toFixed(2).padStart(6)}:1 < ${pair.min}  ${pair.fg} on ${pair.bg}  ${pair.id}  [${pair.state}]`,
    )
    .filter((line) => {
      const key = line.replace(/\[[^\]]*\]$/, '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort()
    .join('\n');
}

describe('contrast — measured from styles/tokens.css and the rendered DOM', () => {
  beforeAll(async () => {
    const snapshots = await collectSnapshots();
    const passes: ReadonlySet<Forced>[] = [
      new Set(),
      new Set([':hover']),
      new Set([':focus-visible']),
      new Set([':focus']),
      new Set([':focus-within']),
      new Set([':active']),
    ];
    for (const theme of THEMES) {
      for (const snapshot of snapshots) {
        for (const forced of passes) {
          const ctx: Ctx = { forced, cache: new Map(), theme };
          const state = `${snapshot.name}${forced.size > 0 ? ` ${[...forced].join('')}` : ''}`;
          for (const element of snapshot.document.querySelectorAll('*')) measureElement(element, ctx, state);
        }
      }
      measureExtras(theme);
    }

    if (process.env['CONTRAST_TABLE']) {
      const seen = new Set<string>();
      const rows = measured
        .filter((pair) => {
          const key = `${pair.theme}|${pair.id}|${pair.fg}|${pair.bg}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .sort((a, b) => a.id.localeCompare(b.id) || a.theme.localeCompare(b.theme));
      console.log(`\n${'theme'.padEnd(6)}${'ratio'.padStart(7)}  min   fg       on bg    pair`);
      for (const pair of rows) {
        console.log(
          `${pair.theme.padEnd(6)}${pair.ratio.toFixed(2).padStart(7)}  ${String(pair.min).padEnd(4)}  ${pair.fg}  ${pair.bg}  ${pair.id}`,
        );
      }
      console.log(`\n${rows.length} distinct pairs from ${measured.length} measurements\n`);
    }
  }, 180_000);

  it('measures a real number of pairs, from a tree the app actually rendered', () => {
    expect(problems.size, [...problems].join('\n')).toBe(0);
    expect(measured.length).toBeGreaterThan(400);
  });

  it('holds every shipped text pair at 4.5:1, in both themes', () => {
    expect(failures('text')).toBe('');
  });

  it('holds every control boundary at 3:1, in both themes', () => {
    expect(failures('boundary')).toBe('');
  });

  it('holds every graphical indicator at 3:1, in both themes', () => {
    expect(failures('graphic')).toBe('');
  });

  it('keeps one legible tone of the overlay chrome on every preview surface', () => {
    expect(failures('two-tone')).toBe('');
  });

  it('never takes the large-text allowance, because nothing shipped is large text', () => {
    expect([...largeText].join('\n')).toBe('');
  });

  it('composites or exempts every dimming opacity in styles/app.css', () => {
    const dimming = appSheet.rules.filter((rule) => {
      const raw = rule.decls.get('opacity');
      if (raw === undefined) return false;
      const value = Number.parseFloat(resolveVars(raw, 'dark'));
      return value > 0 && value < 1;
    });
    const unmeasured = dimming
      .filter((rule) => !EXEMPT_OPACITY[rule.selector] && !liveSelectors.has(rule.selector))
      .map((rule) => `a dimmed state nothing was measured through: ${rule.selector}`);
    const stale = Object.keys(EXEMPT_OPACITY)
      .filter((selector) => !dimming.some((rule) => rule.selector === selector))
      .map((selector) => `an exemption for a dimmed state that no longer exists: ${selector}`);
    expect([...unmeasured, ...stale].join('\n')).toBe('');
  });

  it('measures or exempts every colour token in styles/tokens.css', () => {
    const colourTokens = new Set<string>();
    for (const theme of THEMES) {
      for (const [name, value] of TOKENS[theme]) {
        if (parseColor(resolveVars(value, theme))) colourTokens.add(name);
      }
    }
    const unaccounted = [...colourTokens]
      .filter((name) => !usedTokens.has(name) && !EXEMPT_TOKENS[name])
      .map((name) => `a colour token neither measured nor exempted: ${name}`);
    const stale = Object.keys(EXEMPT_TOKENS)
      .filter((name) => !colourTokens.has(name))
      .map((name) => `an exemption for a token that no longer exists: ${name}`);
    expect([...unaccounted, ...stale].join('\n')).toBe('');
  });

  it('stamps only states the components really set', () => {
    const sources: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory)) {
        const path = `${directory}/${entry}`;
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.tsx') || path.endsWith('.ts')) sources.push(readFileSync(path, 'utf8'));
      }
    };
    walk(repoFile('src/ui'));
    const joined = sources.join('\n');
    expect(
      STATE_ROUNDS.flatMap((round) => round.fixtures)
        .filter((fixture) => !joined.includes(fixture.evidence))
        .map((fixture) => `${fixture.evidence} is stamped by this test but never set by a component`)
        .join('\n'),
    ).toBe('');
  });
});
