/**
 * Per-subject rate limiting.
 *
 * `errors.rateLimited` existed before anything could produce it, which meant the
 * 429 path in the UI was decoration. This makes it real: a sliding window per
 * subject, checked before any quota is reserved so a throttled request is never
 * billed.
 *
 * In-memory like the entitlement store — production swaps the implementation,
 * the interface is `check(subjectId)` throwing on refusal.
 */

import { errors } from './errors.mjs';

export const DEFAULT_WINDOW_MS = 60_000;
export const DEFAULT_MAX_REQUESTS = 12;

export function createRateLimiter({
  windowMs = DEFAULT_WINDOW_MS,
  max = DEFAULT_MAX_REQUESTS,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, {id: string, at: number}[]>} subjectId -> hits in the window */
  const hits = new Map();
  let nextHitId = 1;

  return {
    /**
     * Throws `rate_limited` when the subject is over budget; records the hit
     * otherwise and returns a token identifying THIS hit. Release takes the
     * token rather than the subject: popping the most recent entry frees
     * whichever request happened to push last, which under concurrency is
     * rarely the caller's own.
     */
    check(subjectId) {
      const currentTime = now();
      const cutoff = currentTime - windowMs;
      const recent = (hits.get(subjectId) ?? []).filter((entry) => entry.at > cutoff);

      if (recent.length >= max) {
        const oldest = recent[0]?.at ?? currentTime;
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - currentTime) / 1000));
        hits.set(subjectId, recent);
        throw errors.rateLimited(retryAfterSeconds);
      }

      const token = { id: `hit_${nextHitId++}`, at: currentTime };
      recent.push(token);
      hits.set(subjectId, recent);
      return { subjectId, id: token.id };
    },

    /** Frees the caller's own slot when the work never happened. */
    release(token) {
      if (!token?.subjectId || !token?.id) return;
      const recent = hits.get(token.subjectId);
      if (!recent) return;
      const index = recent.findIndex((entry) => entry.id === token.id);
      if (index !== -1) recent.splice(index, 1);
    },
  };
}
