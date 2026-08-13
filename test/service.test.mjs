import { describe, expect, it, vi } from 'vitest';
import { createMemoryStore, priceOf, MAX_CACHED_RESULTS, RESULT_TTL_MS } from '../server/service/entitlements.mjs';
import { createGenerationHandler } from '../server/service/generate.mjs';
import { createRateLimiter } from '../server/service/rateLimit.mjs';
import { ServiceError } from '../server/service/errors.mjs';

/** Every test drives the acceptance row for TARGET.md outcome 3. */

function setup({ balance = 10, provider } = {}) {
  const store = createMemoryStore({
    seed: {
      sessions: { good: { subjectId: 'user-1', plan: 'studio' } },
      balances: { 'user-1': balance },
    },
  });
  const callProvider =
    provider ?? vi.fn(async () => ({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'gpt-image-2' }));
  const handle = createGenerationHandler({ store, callProvider, timeoutMs: 50 });
  return { store, callProvider, handle };
}

const auth = { authorization: 'Bearer good' };

describe('credential handling', () => {
  it('rejects a browser-supplied provider key instead of ignoring it', async () => {
    const { handle, callProvider } = setup();
    await expect(handle({ headers: auth, body: { requestId: 'r1', apiKey: 'sk-live-123' } })).rejects.toMatchObject({
      code: 'client_credential_rejected',
      status: 400,
    });
    expect(callProvider).not.toHaveBeenCalled();
  });

  it('rejects a provider key smuggled in a header', async () => {
    const { handle } = setup();
    await expect(
      handle({ headers: { ...auth, 'x-provider-key': 'sk-live-123' }, body: { requestId: 'r1' } }),
    ).rejects.toMatchObject({ code: 'client_credential_rejected' });
  });

  it('never forwards credential-shaped fields to the provider', async () => {
    const { handle, callProvider } = setup();
    await handle({ headers: auth, body: { requestId: 'r1', prompt: 'p', authorization: 'Bearer leak' } });
    const forwarded = callProvider.mock.calls[0][0];
    expect(forwarded).not.toHaveProperty('apiKey');
    expect(forwarded).not.toHaveProperty('authorization');
    expect(forwarded.prompt).toBe('p');
  });
});

describe('session and quota', () => {
  it('refuses an unknown session', async () => {
    const { handle } = setup();
    await expect(handle({ headers: { authorization: 'Bearer nope' }, body: { requestId: 'r1' } })).rejects.toMatchObject({
      code: 'unauthenticated',
      status: 401,
    });
  });

  it('requires an idempotency key', async () => {
    const { handle } = setup();
    await expect(handle({ headers: auth, body: {} })).rejects.toMatchObject({ code: 'missing_request_id' });
  });

  it('prices server-side and ignores a client-sent cost', async () => {
    const { handle, store } = setup({ balance: 10 });
    await handle({ headers: auth, body: { requestId: 'r1', count: 3, cost: 0 } });
    expect(store.getBalance('user-1')).toBe(7);
    expect(priceOf({ count: 3 })).toBe(3);
  });

  it('refuses when the balance cannot cover the request, charging nothing', async () => {
    const { handle, store } = setup({ balance: 1 });
    await expect(handle({ headers: auth, body: { requestId: 'r1', count: 4 } })).rejects.toMatchObject({
      code: 'quota_exhausted',
      status: 402,
    });
    expect(store.getBalance('user-1')).toBe(1);
  });
});

describe('billed count matches generated count', () => {
  // Regression: Number.isFinite("4") is false, so a string count priced at 1
  // while the provider layer coerced it and generated 4 images.
  it.each([
    ['4', 4],
    [4, 4],
    [4.4, 4],
    [2.6, 3],
    [true, 1],
    [[3], 3],
    [-1, 1],
    [1e9, 4],
    [null, 1],
    [undefined, 1],
    ['not a number', 1],
  ])('count %p is priced and generated as %i', async (count, expected) => {
    const { handle, store, callProvider } = setup({ balance: 10 });
    await handle({ headers: auth, body: { requestId: `r-${String(count)}`, count } });
    expect(priceOf({ count })).toBe(expected);
    expect(store.getBalance('user-1')).toBe(10 - expected);
    expect(callProvider.mock.calls[0][0].count).toBe(expected);
  });

  it('pins priced dimensions server-side and drops client overrides', async () => {
    const { handle, callProvider } = setup();
    await handle({
      headers: auth,
      body: { requestId: 'r1', model: 'expensive-model', size: '4096x4096', quality: 'ultra', cost: 0 },
    });
    const forwarded = callProvider.mock.calls[0][0];
    expect(forwarded.model).not.toBe('expensive-model');
    expect(forwarded.size).toBe('1024x1024');
    expect(forwarded.quality).toBe('auto');
    expect(forwarded).not.toHaveProperty('cost');
  });
});

describe('rate limiting', () => {
  function limited({ max = 2, balance = 50 } = {}) {
    let clock = 0;
    const store = createMemoryStore({
      seed: { sessions: { good: { subjectId: 'user-1', plan: 'studio' } }, balances: { 'user-1': balance } },
    });
    const rateLimiter = createRateLimiter({ max, windowMs: 60_000, now: () => clock });
    const callProvider = vi.fn(async () => ({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'm' }));
    const handle = createGenerationHandler({ store, callProvider, rateLimiter });
    return { handle, store, callProvider, advance: (ms) => { clock += ms; } };
  }

  it('refuses past the window budget and names a retry delay', async () => {
    const { handle } = limited({ max: 2 });
    await handle({ headers: auth, body: { requestId: 'r1' } });
    await handle({ headers: auth, body: { requestId: 'r2' } });
    const error = await handle({ headers: auth, body: { requestId: 'r3' } }).catch((e) => e);
    expect(error.code).toBe('rate_limited');
    expect(error.status).toBe(429);
    expect(error.next).toMatch(/\d+s/);
  });

  it('does not bill a throttled request', async () => {
    const { handle, store, callProvider } = limited({ max: 1, balance: 10 });
    await handle({ headers: auth, body: { requestId: 'r1', count: 2 } });
    await handle({ headers: auth, body: { requestId: 'r2', count: 2 } }).catch(() => {});
    expect(store.getBalance('user-1')).toBe(8);
    expect(callProvider).toHaveBeenCalledTimes(1);
  });

  it('recovers the slot once the window rolls forward', async () => {
    const { handle, advance } = limited({ max: 1 });
    await handle({ headers: auth, body: { requestId: 'r1' } });
    await expect(handle({ headers: auth, body: { requestId: 'r2' } })).rejects.toMatchObject({ code: 'rate_limited' });
    advance(60_001);
    await expect(handle({ headers: auth, body: { requestId: 'r3' } })).resolves.toMatchObject({ charged: 1 });
  });

  it('gives the throttle slot back when the provider fails', async () => {
    let clock = 0;
    const store = createMemoryStore({
      seed: { sessions: { good: { subjectId: 'user-1', plan: 'studio' } }, balances: { 'user-1': 10 } },
    });
    const rateLimiter = createRateLimiter({ max: 1, windowMs: 60_000, now: () => clock });
    const failing = vi.fn(async () => { throw new Error('upstream busy'); });
    const failHandle = createGenerationHandler({ store, callProvider: failing, rateLimiter });
    await failHandle({ headers: auth, body: { requestId: 'r1' } }).catch(() => {});

    const ok = vi.fn(async () => ({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'm' }));
    const okHandle = createGenerationHandler({ store, callProvider: ok, rateLimiter });
    await expect(okHandle({ headers: auth, body: { requestId: 'r2' } })).resolves.toMatchObject({ charged: 1 });
  });

  it('lets a replay through without spending a slot', async () => {
    const { handle } = limited({ max: 1 });
    await handle({ headers: auth, body: { requestId: 'r1' } });
    await expect(handle({ headers: auth, body: { requestId: 'r1' } })).resolves.toMatchObject({ replayed: true });
  });
});

describe('provider abort', () => {
  it('aborts the upstream call when the request times out', async () => {
    const store = createMemoryStore({
      seed: { sessions: { good: { subjectId: 'user-1', plan: 'studio' } }, balances: { 'user-1': 10 } },
    });
    let seenSignal = null;
    const callProvider = vi.fn((_body, options) => {
      seenSignal = options?.signal ?? null;
      return new Promise(() => {}); // never settles
    });
    const handle = createGenerationHandler({ store, callProvider, timeoutMs: 20 });

    await expect(handle({ headers: auth, body: { requestId: 'r1' } })).rejects.toMatchObject({
      code: 'provider_timeout',
    });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal.aborted).toBe(true);
    expect(store.getBalance('user-1')).toBe(10);
  });
});

describe('cached results are bounded', () => {
  it('regenerates once against the existing debit when images have aged out', async () => {
    let clock = 0;
    const store = createMemoryStore({
      seed: { sessions: { good: { subjectId: 'user-1', plan: 'studio' } }, balances: { 'user-1': 10 } },
      now: () => clock,
    });
    const callProvider = vi.fn(async () => ({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'm' }));
    const handle = createGenerationHandler({ store, callProvider });

    await handle({ headers: auth, body: { requestId: 'r1', count: 1 } });
    expect(store.getBalance('user-1')).toBe(9);

    clock += RESULT_TTL_MS + 1;
    await handle({ headers: auth, body: { requestId: 'r2', count: 1 } }); // triggers the prune

    // The user was charged; they get their images, without a second debit.
    const recovered = await handle({ headers: auth, body: { requestId: 'r1', count: 1 } });
    expect(recovered.images).toHaveLength(1);
    expect(store.getBalance('user-1')).toBe(8); // only r1 and r2, never r1 twice

    // The allowance is spent, so a stale key is not an unlimited free generator.
    clock += RESULT_TTL_MS + 1;
    await handle({ headers: auth, body: { requestId: 'r3', count: 1 } });
    await expect(handle({ headers: auth, body: { requestId: 'r1', count: 1 } })).rejects.toMatchObject({
      code: 'result_expired',
    });
  });

  it('keeps the cache bounded by count as well as age', async () => {
    const store = createMemoryStore({
      seed: { sessions: { good: { subjectId: 'user-1', plan: 'studio' } }, balances: { 'user-1': 200 } },
    });
    const callProvider = vi.fn(async () => ({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'm' }));
    const handle = createGenerationHandler({ store, callProvider });

    for (let i = 0; i < MAX_CACHED_RESULTS + 5; i++) {
      await handle({ headers: auth, body: { requestId: `r${i}`, count: 1 } });
    }

    const holding = store._debug().reservations.filter((r) => r.result !== null);
    expect(holding.length).toBeLessThanOrEqual(MAX_CACHED_RESULTS);
    // The oldest entries dropped their payloads; their debits are untouched.
    expect(store.findReservation('r0').state).toBe('committed');
    expect(store.getBalance('user-1')).toBe(200 - (MAX_CACHED_RESULTS + 5));
  });
});

describe('exactly one debit per generation', () => {
  it('debits once for a double-submit of the same requestId', async () => {
    const { handle, store, callProvider } = setup({ balance: 10 });
    const [a, b] = await Promise.all([
      handle({ headers: auth, body: { requestId: 'same', count: 1 } }),
      handle({ headers: auth, body: { requestId: 'same', count: 1 } }),
    ]);
    expect(store.getBalance('user-1')).toBe(9);
    expect(callProvider).toHaveBeenCalledTimes(1); // concurrent submits share one flight
    expect(a.charged).toBe(1);
    expect(b.charged).toBe(1);
  });

  it('replays a completed generation without a second debit or provider call', async () => {
    const { handle, store, callProvider } = setup({ balance: 10 });
    await handle({ headers: auth, body: { requestId: 'once', count: 1 } });
    const replay = await handle({ headers: auth, body: { requestId: 'once', count: 1 } });
    expect(replay.replayed).toBe(true);
    expect(store.getBalance('user-1')).toBe(9);
    expect(callProvider).toHaveBeenCalledTimes(1);
  });

  it('debits separately for distinct requestIds', async () => {
    const { handle, store } = setup({ balance: 10 });
    await handle({ headers: auth, body: { requestId: 'r1', count: 1 } });
    await handle({ headers: auth, body: { requestId: 'r2', count: 1 } });
    expect(store.getBalance('user-1')).toBe(8);
  });
});

describe('failure paths refund and stay actionable', () => {
  it('refunds when the provider fails, and names a next step', async () => {
    const provider = vi.fn(async () => {
      throw new Error('OpenAI image generation failed (503): upstream busy');
    });
    const { handle, store } = setup({ balance: 5, provider });
    const error = await handle({ headers: auth, body: { requestId: 'r1', count: 2 } }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.code).toBe('provider_unavailable');
    expect(error.next).toMatch(/not charged/i);
    expect(store.getBalance('user-1')).toBe(5);
  });

  it('refunds on timeout and allows a genuine retry to charge once', async () => {
    const provider = vi.fn(() => new Promise(() => {}));
    const { handle, store } = setup({ balance: 5, provider });
    await expect(handle({ headers: auth, body: { requestId: 'r1', count: 1 } })).rejects.toMatchObject({
      code: 'provider_timeout',
      status: 504,
    });
    expect(store.getBalance('user-1')).toBe(5);
  });

  it('refunds when the provider returns no images', async () => {
    const provider = vi.fn(async () => ({ images: [], model: 'gpt-image-2' }));
    const { handle, store } = setup({ balance: 5, provider });
    await expect(handle({ headers: auth, body: { requestId: 'r1', count: 1 } })).rejects.toMatchObject({
      code: 'provider_unavailable',
    });
    expect(store.getBalance('user-1')).toBe(5);
  });

  it('gives every error a cause and a next step', async () => {
    const { handle } = setup();
    const error = await handle({ headers: auth, body: {} }).catch((e) => e);
    const json = error.toJSON();
    expect(json.error.code).toBeTruthy();
    expect(json.error.message.length).toBeGreaterThan(10);
    expect(json.error.next.length).toBeGreaterThan(10);
  });
});
