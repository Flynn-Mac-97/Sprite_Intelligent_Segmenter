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
  /** @type {Map<string, number[]>} subjectId -> request timestamps in the window */
  const hits = new Map();

  return {
    /** Throws `rate_limited` when the subject is over budget; records the hit otherwise. */
    check(subjectId) {
      const currentTime = now();
      const cutoff = currentTime - windowMs;
      const recent = (hits.get(subjectId) ?? []).filter((t) => t > cutoff);

      if (recent.length >= max) {
        const oldest = recent[0] ?? currentTime;
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - currentTime) / 1000));
        hits.set(subjectId, recent);
        throw errors.rateLimited(retryAfterSeconds);
      }

      recent.push(currentTime);
      hits.set(subjectId, recent);
    },

    /** Frees a slot when the work never happened, so a refund also refunds the quota. */
    release(subjectId) {
      const recent = hits.get(subjectId);
      if (recent && recent.length > 0) recent.pop();
    },
  };
}
