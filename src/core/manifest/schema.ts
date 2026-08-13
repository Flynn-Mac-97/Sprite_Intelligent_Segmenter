/**
 * Manifest validation.
 *
 * The published contract is `schema/sprite-manifest.schema.json` (JSON Schema
 * draft 2020-12). This module compiles that file with Ajv and turns Ajv's error
 * objects into sentences a human can act on.
 *
 * Environment: no node built-ins, no DOM. The schema is imported as a module
 * (Vite and vitest both inline JSON), so this runs unchanged in a browser, in a
 * Web Worker, and under `vitest --environment node`. The reference adapter in
 * `tools/reference-adapter.mjs` reads the same file from disk instead, so the
 * two validators can never drift.
 */

import Ajv2020, { type ErrorObject } from 'ajv/dist/2020.js';
import type { SpriteManifest } from '../contracts';
import schemaDocument from '../../../schema/sprite-manifest.schema.json';

export type ManifestValidationResult = { valid: true } | { valid: false; errors: string[] };

/** The raw schema document, for tooling that wants to publish or serve it. */
export const SPRITE_MANIFEST_SCHEMA = schemaDocument;

/** `$id` of the schema this build validates against. */
export const SPRITE_MANIFEST_SCHEMA_ID: string = schemaDocument.$id;

/**
 * Compiled lazily: Ajv codegen costs a few milliseconds, and a module that only
 * wants `SPRITE_MANIFEST_SCHEMA` should not pay it.
 */
let compiled: ((value: unknown) => boolean) | null = null;
let compiledErrors: () => ErrorObject[] | null | undefined = () => null;

function validator(): (value: unknown) => boolean {
  if (compiled) return compiled;
  // `strict: true` makes Ajv reject a malformed schema loudly instead of
  // silently ignoring a mistyped keyword — worth it for a published contract.
  const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
  const validate = ajv.compile(schemaDocument);
  compiled = validate as (value: unknown) => boolean;
  compiledErrors = () => validate.errors;
  return compiled;
}

/**
 * Validate an unknown value against the published manifest schema.
 *
 * Returns every problem found, not just the first, so a failing export can be
 * fixed in one pass.
 */
export function validateManifest(value: unknown): ManifestValidationResult {
  const validate = validator();
  if (validate(value)) return { valid: true };
  const errors = compiledErrors() ?? [];
  const messages = errors.map(describeError);
  return {
    valid: false,
    errors: messages.length > 0 ? dedupe(messages) : ['manifest failed validation for an unreported reason'],
  };
}

/**
 * Narrowing wrapper for callers that would otherwise cast. Throws with the full
 * error list, which is what an export path wants: never ship an invalid file.
 */
export function assertValidManifest(value: unknown): asserts value is SpriteManifest {
  const result = validateManifest(value);
  if (!result.valid) {
    throw new Error(`Invalid sprite manifest:\n  - ${result.errors.join('\n  - ')}`);
  }
}

/**
 * Ajv errors are precise but telegraphic. Fold the useful half of `params` into
 * the sentence so `/frames/0` alone never has to be interpreted.
 */
export function describeError(error: ErrorObject): string {
  const path = error.instancePath === '' ? '(root)' : error.instancePath;
  const message = error.message ?? 'is invalid';
  const params: Record<string, unknown> = error.params;

  switch (error.keyword) {
    case 'required': {
      const missing = String(params['missingProperty'] ?? '?');
      return `${path}: missing required property "${missing}"`;
    }
    case 'additionalProperties': {
      const extra = String(params['additionalProperty'] ?? '?');
      return `${path}: unexpected property "${extra}" (the manifest schema is closed; remove it or extend the schema)`;
    }
    case 'enum': {
      const allowed = params['allowedValues'];
      return `${path}: ${message} (${JSON.stringify(allowed)})`;
    }
    case 'const': {
      const allowed = params['allowedValue'];
      return `${path}: ${message} (${JSON.stringify(allowed)})`;
    }
    case 'pattern': {
      const pattern = String(params['pattern'] ?? '');
      return `${path}: ${message} — /${pattern}/`;
    }
    default:
      return `${path}: ${message}`;
  }
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
