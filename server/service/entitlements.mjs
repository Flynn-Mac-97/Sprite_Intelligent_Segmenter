/**
 * Subscription entitlement + token metering.
 *
 * TARGET.md outcome 3 requires: quota and debit decided server-side, and exactly
 * one debit per generation under retry or double-submit. That is enforced here
 * with a reserve/commit/release cycle keyed by a client-supplied idempotency key.
 *
 * The in-memory store below is the development implementation. Production swaps
 * `createMemoryStore()` for a durable one — the interface is the contract:
 *
 *   resolveSession(token) -> { subjectId, plan } | null
 *   getBalance(subjectId) -> number
 *   reserve({ subjectId, requestId, cost }) -> Reservation
 *   commit(reservationId)  -> Reservation
 *   release(reservationId) -> Reservation
 *
 * A Reservation is { id, requestId, subjectId, cost, state, balanceAfter, result }.
 * `state` is 'reserved' | 'committed' | 'released'.
 *
 * Nothing here touches the filesystem. Sprite bytes never reach this module.
 */

import { errors } from './errors.mjs';

/** Image counts accepted from a client, before pricing. */
export const MIN_IMAGE_COUNT = 1;
export const MAX_IMAGE_COUNT = 4;

/**
 * Normalises a client-supplied image count to the integer the provider will
 * actually be asked for.
 *
 * This must coerce, not merely test: `Number.isFinite("4")` is false, so a
 * string count used to price at 1 while the provider layer's `Number(...)`
 * happily generated 4 images. Price and provider now read the same number.
 */
export function normaliseCount(count) {
  const value = Number(count);
  if (!Number.isFinite(value)) return MIN_IMAGE_COUNT;
  return Math.max(MIN_IMAGE_COUNT, Math.min(MAX_IMAGE_COUNT, Math.round(value)));
}

/** Flat pricing for now: one token per generated image. */
export function priceOf({ count = 1 } = {}) {
  return normaliseCount(count);
}

/**
 * A committed reservation keeps its images only long enough to absorb a
 * double-submit or an immediate retry. Holding base64 PNGs indefinitely would
 * grow the heap without bound and would contradict the transit-only promise, so
 * results expire by age and by count; the debit record itself is permanent.
 */
export const RESULT_TTL_MS = 5 * 60_000;
export const MAX_CACHED_RESULTS = 32;

/**
 * How many times an already-paid generation may be produced again after its
 * images have expired. Without this a user who was charged and then came back
 * late was stuck: the debit stood, the images were gone, and every retry of the
 * same idempotency key failed forever. One re-run honours what they paid for
 * while keeping a stale key from becoming an unlimited free generator.
 */
export const MAX_REOPENS = 1;

export function createMemoryStore({ seed = {}, now = () => Date.now() } = {}) {
  /** @type {Map<string, {subjectId: string, plan: string}>} */
  const sessions = new Map();
  /** @type {Map<string, number>} */
  const balances = new Map();
  /** @type {Map<string, object>} */
  const reservationsByRequestId = new Map();
  /** @type {Map<string, object>} */
  const reservationsById = new Map();
  /** Ids of committed reservations still holding image payloads, oldest first. */
  const resultOrder = [];
  let nextId = 1;

  /** Drops cached images once they age out or the cache is over its cap. */
  function pruneResults() {
    const cutoff = now() - RESULT_TTL_MS;
    while (resultOrder.length > 0) {
      const oldestId = resultOrder[0];
      const oldest = reservationsById.get(oldestId);
      const expired = !oldest || oldest.committedAt <= cutoff;
      if (!expired && resultOrder.length <= MAX_CACHED_RESULTS) break;
      resultOrder.shift();
      if (oldest) oldest.result = null;
    }
  }

  for (const [token, entry] of Object.entries(seed.sessions ?? {})) {
    sessions.set(token, entry);
  }
  for (const [subjectId, balance] of Object.entries(seed.balances ?? {})) {
    balances.set(subjectId, balance);
  }

  return {
    resolveSession(token) {
      if (!token) return null;
      return sessions.get(token) ?? null;
    },

    getBalance(subjectId) {
      return balances.get(subjectId) ?? 0;
    },

    /**
     * Registers a session token. Production issues these from the subscription
     * system; the dev server uses it so the metered path is reachable locally
     * without a browser ever holding a provider credential.
     */
    issueSession(token, { subjectId, plan = 'studio', balance }) {
      sessions.set(token, { subjectId, plan });
      if (balance !== undefined && !balances.has(subjectId)) balances.set(subjectId, balance);
      return { token, subjectId, plan, balance: balances.get(subjectId) ?? 0 };
    },

    /** Lets a caller see an existing reservation without creating one. */
    findReservation(requestId) {
      return reservationsByRequestId.get(requestId) ?? null;
    },

    /**
     * Idempotent. A repeat of the same requestId returns the SAME reservation —
     * a second debit is impossible, which is what makes double-submit safe.
     */
    reserve({ subjectId, requestId, cost }) {
      const existing = reservationsByRequestId.get(requestId);
      if (existing) {
        if (existing.subjectId !== subjectId) throw errors.unauthenticated();
        return existing;
      }

      const balance = balances.get(subjectId) ?? 0;
      if (balance < cost) throw errors.quotaExhausted(balance);

      balances.set(subjectId, balance - cost);
      const reservation = {
        id: `res_${nextId++}`,
        requestId,
        subjectId,
        cost,
        state: 'reserved',
        balanceAfter: balance - cost,
        result: null,
      };
      reservationsByRequestId.set(requestId, reservation);
      reservationsById.set(reservation.id, reservation);
      return reservation;
    },

    commit(reservationId, result = null) {
      const reservation = reservationsById.get(reservationId);
      if (!reservation) throw errors.missingRequestId();
      if (reservation.state === 'reserved') {
        reservation.state = 'committed';
        reservation.result = result;
        reservation.committedAt = now();
        resultOrder.push(reservation.id);
        pruneResults();
      }
      return reservation;
    },

    /**
     * Lets an already-charged generation run again once its images have aged
     * out, against the debit that was already taken. Returns false when the
     * reservation is not eligible, which is when the caller should surface a
     * terminal error instead.
     */
    reopenForRegeneration(reservationId) {
      const reservation = reservationsById.get(reservationId);
      if (!reservation) return false;
      if (reservation.state !== 'committed' || reservation.result) return false;
      if ((reservation.reopens ?? 0) >= MAX_REOPENS) return false;

      reservation.reopens = (reservation.reopens ?? 0) + 1;
      reservation.state = 'reserved';
      return true;
    },

    /** Refunds a reservation whose generation never produced an image. */
    release(reservationId) {
      const reservation = reservationsById.get(reservationId);
      if (!reservation) return null;
      // A reopened reservation already delivered its images once. Refunding it
      // now would hand back credit for work the user received, so a failed
      // re-run of an expired result leaves the original debit standing.
      if ((reservation.reopens ?? 0) > 0) return reservation;
      if (reservation.state === 'reserved') {
        reservation.state = 'released';
        const balance = balances.get(reservation.subjectId) ?? 0;
        balances.set(reservation.subjectId, balance + reservation.cost);
        reservation.balanceAfter = balance + reservation.cost;
        // A released reservation must not block a genuine retry of the same work.
        reservationsByRequestId.delete(reservation.requestId);
      }
      return reservation;
    },

    /** Test/debug helper. Not part of the production interface. */
    _debug() {
      return { balances: new Map(balances), reservations: [...reservationsById.values()] };
    },
  };
}
