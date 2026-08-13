/**
 * Metered generation handler.
 *
 * Trust rules this file enforces (TARGET.md outcome 3):
 *  - the browser never supplies a provider credential; `apiKey` in the body is a
 *    hard rejection, not a silently ignored field;
 *  - quota and debit are decided here, never by the client;
 *  - one debit per generation under retry or double-submit, via requestId;
 *  - sprite bytes are held for the request only — this module never imports `fs`.
 */

import { errors, toServiceError } from './errors.mjs';
import { createMemoryStore, normaliseCount, priceOf } from './entitlements.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Everything that costs money is decided here, not by the caller. A client that
 * asks for a pricier model, a larger size, or a higher quality tier under flat
 * pricing would otherwise set our margin, so these are pinned server-side and
 * client values for them are dropped.
 */
const DEFAULT_POLICY = {
  model: process.env.OPENAI_IMAGE_MODEL ?? 'gpt-image-2',
  size: '1024x1024',
  quality: 'auto',
  background: 'transparent',
};

/**
 * @param {object} deps
 * @param {ReturnType<typeof createMemoryStore>} deps.store
 * @param {(body: object) => Promise<{images: {dataUrl: string}[], model: string}>} deps.callProvider
 *        Server-side provider call. Receives the sanitised body, never a client key.
 * @param {number} [deps.timeoutMs]
 */
export function createGenerationHandler({
  store,
  callProvider,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  policy = {},
  rateLimiter = null,
}) {
  const pricingPolicy = { ...DEFAULT_POLICY, ...policy };

  /**
   * Concurrent submissions of the same requestId share one provider call.
   * Without this, a double-click bills once (the reservation is idempotent) but
   * still burns two upstream generations.
   */
  const inflight = new Map();

  return async function handleGenerate({ headers = {}, body = {} }) {
    // 1. The browser must not carry a provider credential at all.
    if (body.apiKey !== undefined || headers['x-provider-key'] !== undefined) {
      throw errors.clientCredentialRejected();
    }

    // 2. Session -> subject. No session, no generation (editing still works offline).
    const session = store.resolveSession(bearerToken(headers));
    if (!session) throw errors.unauthenticated();

    // 3. Idempotency key is mandatory: it is what makes a double-submit safe.
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
    if (!requestId) throw errors.missingRequestId();

    // 4. Throttle before reserving, so a refused request is never billed.
    //    A replay of work already done is not new load, so it skips the limiter.
    const alreadyDone = store.findReservation?.(requestId)?.state === 'committed';
    const rateToken = rateLimiter && !alreadyDone ? rateLimiter.check(session.subjectId) : null;

    // 5. Server prices the request. A client-sent cost is ignored by construction,
    //    and the count the provider is asked for is the same one that was billed.
    const count = normaliseCount(body.count);
    const cost = priceOf({ count });
    const reservation = store.reserve({ subjectId: session.subjectId, requestId, cost });

    // A repeat of a completed generation replays the stored result without
    // charging again and without calling the provider a second time.
    if (reservation.state === 'committed') {
      // A cached result replays without touching the provider.
      if (reservation.result) {
        return { ...reservation.result, balance: store.getBalance(session.subjectId), replayed: true };
      }
      // The images aged out but the debit stands. Honour what was paid for by
      // regenerating once against the existing charge; only refuse when that
      // allowance is spent, so a user is never left charged with nothing.
      if (!store.reopenForRegeneration?.(reservation.id)) throw errors.resultExpired();
    }

    const flightKey = `${session.subjectId}:${requestId}`;
    const existingFlight = inflight.get(flightKey);
    if (existingFlight) return existingFlight;

    const flight = run().finally(() => inflight.delete(flightKey));
    inflight.set(flightKey, flight);
    return flight;

    async function run() {
      // Aborting on timeout matters twice over: it stops us paying the provider
      // for a generation nobody will receive, and it stops a user's retry from
      // racing a still-running upstream call.
      const controller = new AbortController();
      try {
        const result = await withTimeout(
          callProvider(providerRequest(body, count, pricingPolicy), { signal: controller.signal }),
          timeoutMs,
          controller,
        );

        if (!result?.images?.length) throw errors.providerUnavailable('no image data returned');

        const payload = {
          images: result.images,
          model: result.model,
          generationId: reservation.id,
          charged: cost,
        };
        store.commit(reservation.id, payload);
        return { ...payload, balance: store.getBalance(session.subjectId), replayed: false };
      } catch (error) {
        // The user is not billed for our provider's bad day, and a refunded
        // attempt gives its own throttle slot back — by token, so concurrency
        // cannot free somebody else's.
        store.release(reservation.id);
        if (rateToken) rateLimiter?.release(rateToken);
        throw toServiceError(error);
      }
    }
  };
}

/**
 * Builds the provider request from scratch rather than forwarding the client's
 * body. An allowlist beats a blocklist here: nothing credential-shaped can slip
 * through a field we never copy, and every priced dimension comes from policy.
 */
function providerRequest(body, count, policy) {
  return {
    prompt: typeof body.prompt === 'string' ? body.prompt : '',
    sprite: body.sprite,
    styleReferences: Array.isArray(body.styleReferences) ? body.styleReferences.slice(0, 15) : [],
    count,
    model: policy.model,
    size: policy.size,
    quality: policy.quality,
    background: policy.background,
  };
}

function bearerToken(headers) {
  const raw = headers.authorization ?? headers.Authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  return match ? match[1].trim() : '';
}

function withTimeout(promise, ms, controller) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      controller?.abort();
      reject(errors.providerTimeout());
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
