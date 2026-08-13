import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDurableStore } from '../server/service/durableStore.mjs';
import { createGenerationHandler } from '../server/service/generate.mjs';
import { createRateLimiter } from '../server/service/rateLimit.mjs';

/**
 * TARGET.md outcome 3's fail condition includes "double-debit". Idempotency that
 * lives in a Map dies with the process, so these tests restart the store between
 * requests — the cheapest simulation of a redeploy or a second instance.
 */

let dir;
let path;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sis-store-'));
  path = join(dir, 'entitlements.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function open(now = () => 1_000) {
  const store = createDurableStore({ path, now });
  const callProvider = vi.fn(async () => ({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'm' }));
  const handle = createGenerationHandler({ store, callProvider });
  return { store, handle, callProvider };
}

const auth = { authorization: 'Bearer tok' };

function seed(store) {
  store.issueSession('tok', { subjectId: 'user-1', balance: 10 });
}

describe('durability across process restarts', () => {
  it('does not re-charge the same requestId after a restart', async () => {
    const first = open();
    seed(first.store);
    await first.handle({ headers: auth, body: { requestId: 'r1', count: 2 } });
    expect(first.store.getBalance('user-1')).toBe(8);

    // A new process, same ledger on disk.
    const second = open();
    expect(second.store.getBalance('user-1')).toBe(8);

    // The images were memory-only, so they are gone — but the debit stands and
    // the reservation is honoured with one regeneration rather than a new charge.
    const replay = await second.handle({ headers: auth, body: { requestId: 'r1', count: 2 } });
    expect(replay.images).toHaveLength(1);
    expect(second.store.getBalance('user-1')).toBe(8);
  });

  it('keeps balances and sessions across a restart', () => {
    const first = open();
    seed(first.store);
    expect(first.store.resolveSession('tok')).toMatchObject({ subjectId: 'user-1' });

    const second = open();
    expect(second.store.resolveSession('tok')).toMatchObject({ subjectId: 'user-1' });
    expect(second.store.getBalance('user-1')).toBe(10);
  });

  it('lets a refunded request charge again after a restart, since nothing was delivered', async () => {
    const failing = createDurableStore({ path });
    seed(failing);
    const handle = createGenerationHandler({
      store: failing,
      callProvider: vi.fn(async () => {
        throw new Error('upstream down');
      }),
    });
    await handle({ headers: auth, body: { requestId: 'r1', count: 1 } }).catch(() => {});
    expect(failing.getBalance('user-1')).toBe(10);

    const second = open();
    await second.handle({ headers: auth, body: { requestId: 'r1', count: 1 } });
    expect(second.store.getBalance('user-1')).toBe(9);
  });

  it('never writes image bytes to disk', async () => {
    const { store, handle } = open();
    seed(store);
    await handle({ headers: auth, body: { requestId: 'r1', count: 1 } });
    const ledger = readFileSync(path, 'utf8');
    expect(ledger).not.toContain('data:image');
    expect(ledger).not.toContain('base64');
  });

  it('refuses to start on an unreadable ledger rather than zeroing balances', () => {
    writeFileSync(path, '{not json', 'utf8');
    expect(() => createDurableStore({ path })).toThrow(/not valid JSON/);
  });

  it('refuses a ledger written by a future schema version', () => {
    writeFileSync(path, JSON.stringify({ version: 99, balances: {}, sessions: {}, reservations: [] }), 'utf8');
    expect(() => createDurableStore({ path })).toThrow(/version 99/);
  });
});

describe('refund correctness', () => {
  it('does not refund a reopened reservation whose images were already delivered', async () => {
    let clock = 0;
    const store = createDurableStore({ path, now: () => clock });
    seed(store);

    const flaky = vi
      .fn()
      .mockResolvedValueOnce({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'm' })
      .mockRejectedValueOnce(new Error('upstream down'));
    const handle = createGenerationHandler({ store, callProvider: flaky });

    await handle({ headers: auth, body: { requestId: 'r1', count: 1 } });
    expect(store.getBalance('user-1')).toBe(9);

    // Expire the cached images, then fail the re-run. The user already received
    // images once, so the debit must stand.
    clock += 10 * 60_000;
    await handle({ headers: auth, body: { requestId: 'r1', count: 1 } }).catch(() => {});
    expect(store.getBalance('user-1')).toBe(9);
  });
});

describe('rate limiter releases the caller own slot', () => {
  it('frees the failing request slot, not whichever pushed last', async () => {
    const store = createDurableStore({ path });
    seed(store);
    const limiter = createRateLimiter({ max: 2, windowMs: 60_000, now: () => 0 });

    const slow = createGenerationHandler({
      store,
      rateLimiter: limiter,
      callProvider: vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error('upstream down')), 5);
          }),
      ),
    });
    const fast = createGenerationHandler({
      store,
      rateLimiter: limiter,
      callProvider: vi.fn(async () => ({ images: [{ dataUrl: 'data:image/png;base64,AAA' }], model: 'm' })),
    });

    const failing = slow({ headers: auth, body: { requestId: 'slow', count: 1 } }).catch(() => 'failed');
    await fast({ headers: auth, body: { requestId: 'fast', count: 1 } });
    await failing;

    // The failed request returned its own slot, so one request fits again while
    // the successful one still holds its slot.
    await expect(fast({ headers: auth, body: { requestId: 'third', count: 1 } })).resolves.toMatchObject({
      charged: 1,
    });
    await expect(fast({ headers: auth, body: { requestId: 'fourth', count: 1 } })).rejects.toMatchObject({
      code: 'rate_limited',
    });
  });
});
