/**
 * Browser client for the metered generation service.
 *
 * TARGET.md outcome 3 shapes every decision here:
 *  - no provider credential ever lives in this file or in browser storage; the
 *    only thing the browser holds is our own session token;
 *  - the server decides quota and price, so nothing here reports a balance it
 *    computed itself — it only displays what the server returned;
 *  - a retry reuses the same `requestId`, so a double-submit cannot double-bill;
 *  - availability is a capability probe, never a hostname check.
 */

import type { GenerationProvenance } from './contracts';

const SESSION_STORAGE_KEY = 'sis.session';

export interface GenerationCapability {
  available: boolean;
  /** Why generation is unavailable, phrased for display next to the disabled UI. */
  reason?: string;
  plan?: string;
  balance?: number;
}

export interface GenerationRequest {
  /** Stable per attempt: reused on retry so the service debits once. */
  requestId: string;
  prompt: string;
  sprite: { dataUrl: string };
  styleReferences: { dataUrl: string; name: string }[];
  model?: string;
  size?: string;
  quality?: string;
  count?: number;
}

export interface GenerationSuccess {
  images: { dataUrl: string; revisedPrompt?: string | null }[];
  model: string;
  generationId: string;
  charged: number;
  balance: number;
  replayed: boolean;
}

export class GenerationError extends Error {
  readonly code: string;
  /** What the user should do next. Outcome 3 fails on messages without one. */
  readonly next: string;

  constructor(code: string, message: string, next: string) {
    super(message);
    this.name = 'GenerationError';
    this.code = code;
    this.next = next;
  }
}

/** Session token lives in memory, mirrored to sessionStorage so a reload survives. */
let sessionToken: string | null = null;

/**
 * Development sign-in. Asks the service to issue one of ITS session tokens and
 * stores it; the browser never sees a provider credential either way. Returns
 * false when the deployment has no dev login, which is the normal hosted case.
 */
export async function devSignIn(baseUrl = ''): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/api/session/dev`, { method: 'POST' });
    if (!response.ok) return false;
    const data = (await response.json()) as { token?: string };
    if (!data.token) return false;
    setSessionToken(data.token);
    return true;
  } catch {
    return false;
  }
}

/**
 * Adopts a session handed over by the surrounding site — either `?session=` on
 * the URL (stripped immediately so it cannot be copied out of the address bar
 * or leak through a Referer header) or one already in sessionStorage.
 */
export function adoptSessionFromLocation(): string | null {
  try {
    const url = new URL(window.location.href);
    const fromQuery = url.searchParams.get('session');
    if (fromQuery) {
      setSessionToken(fromQuery);
      url.searchParams.delete('session');
      window.history.replaceState({}, '', url.toString());
      return fromQuery;
    }
  } catch {
    // A malformed URL is not a reason to fail startup.
  }
  return getSessionToken();
}

export function setSessionToken(token: string | null): void {
  sessionToken = token;
  try {
    if (token) sessionStorage.setItem(SESSION_STORAGE_KEY, token);
    else sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Private-mode storage refusal is not fatal: the in-memory token still works.
  }
}

export function getSessionToken(): string | null {
  if (sessionToken) return sessionToken;
  try {
    sessionToken = sessionStorage.getItem(SESSION_STORAGE_KEY);
  } catch {
    sessionToken = null;
  }
  return sessionToken;
}

/**
 * Asks the deployment what it can do. A static host answers 404/405 and the
 * generation panel disables itself with that reason shown — no hostname list,
 * so a rename or a custom domain cannot silently mislabel the build.
 */
export async function probeCapability(baseUrl = ''): Promise<GenerationCapability> {
  const token = getSessionToken();
  if (!token) {
    return { available: false, reason: 'Sign in to generate. Editing and export work signed out.' };
  }

  try {
    const response = await fetch(`${baseUrl}/api/session`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (response.status === 404 || response.status === 405) {
      return { available: false, reason: 'This deployment has no generation service. Editing and export still work.' };
    }
    if (response.status === 401) {
      return { available: false, reason: 'Your session expired. Sign in again to generate.' };
    }
    if (!response.ok) {
      return { available: false, reason: `Generation service unavailable (${response.status}). Retry shortly.` };
    }

    const data = (await response.json()) as { plan?: string; balance?: number };
    return { available: true, plan: data.plan, balance: data.balance };
  } catch {
    return { available: false, reason: 'Cannot reach the generation service. You are offline or it is down.' };
  }
}

export async function generate(request: GenerationRequest, baseUrl = ''): Promise<GenerationSuccess> {
  const token = getSessionToken();
  if (!token) {
    throw new GenerationError(
      'unauthenticated',
      'No session is active.',
      'Sign in, then retry. Editing and export keep working while signed out.',
    );
  }

  const response = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    // No apiKey field exists here by construction; the service rejects one anyway.
    body: JSON.stringify(request),
  });

  const payload = (await response.json().catch(() => null)) as
    | { error?: { code?: string; message?: string; next?: string } }
    | GenerationSuccess
    | null;

  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string; next?: string } } | null)?.error;
    throw new GenerationError(
      error?.code ?? 'generation_failed',
      error?.message ?? `The generation service returned ${response.status}.`,
      error?.next ?? 'Retry in a moment. Nothing is charged for a failed attempt.',
    );
  }

  return payload as GenerationSuccess;
}

/** Provenance stamped onto a generated alternative so it survives export. */
export function provenanceFor(
  request: GenerationRequest,
  result: GenerationSuccess,
  sourceHash: string,
): GenerationProvenance {
  return {
    model: result.model,
    prompt: request.prompt,
    sourceHash,
    createdAt: Date.now(),
    generationId: result.generationId,
  };
}

/** Stable id per generation attempt; reuse it verbatim when retrying. */
export function newRequestId(): string {
  return `gen_${crypto.randomUUID()}`;
}
