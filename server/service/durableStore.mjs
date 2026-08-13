/**
 * A restart-durable entitlement store.
 *
 * The in-memory store loses every reservation when the process dies, so the
 * same requestId re-reserves and re-charges after a restart or on a second
 * instance — the exact double-debit TARGET.md outcome 3 forbids. Idempotency
 * that does not outlive the process is not idempotency.
 *
 * This implementation keeps the same interface as `createMemoryStore` and
 * persists to a JSON file with an append-then-rename write, so a crash mid-write
 * leaves the previous good file intact rather than a truncated one. It is honest
 * about its own limits: a single file serialised through one process is right
 * for a studio-sized deployment and for local development, and wrong for
 * multiple instances behind a load balancer, which need a database row with a
 * unique constraint on (subjectId, requestId). The interface is the contract, so
 * that swap is a file change, not a redesign.
 *
 * Sprite bytes are never persisted: only the debit record and the metadata a
 * replay needs. Cached images stay in memory and expire there.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { errors } from './errors.mjs';
import { MAX_CACHED_RESULTS, MAX_REOPENS, RESULT_TTL_MS } from './entitlements.mjs';

const SCHEMA_VERSION = 1;

export function createDurableStore({ path, now = () => Date.now() }) {
  if (!path) throw new Error('createDurableStore requires a file path.');

  const state = load(path);
  /** Image payloads are deliberately memory-only — see the file header. */
  const results = new Map();
  const resultOrder = [];

  function persist() {
    const snapshot = {
      version: SCHEMA_VERSION,
      balances: Object.fromEntries(state.balances),
      sessions: Object.fromEntries(state.sessions),
      // Reservations carry no image data, so this file is small and boring.
      reservations: [...state.reservationsById.values()].map(({ result: _result, ...rest }) => rest),
    };

    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify(snapshot, null, 2), 'utf8');
    renameSync(temporary, path);
  }

  function pruneResults() {
    const cutoff = now() - RESULT_TTL_MS;
    while (resultOrder.length > 0) {
      const oldestId = resultOrder[0];
      const committedAt = state.reservationsById.get(oldestId)?.committedAt ?? 0;
      const expired = committedAt <= cutoff;
      if (!expired && resultOrder.length <= MAX_CACHED_RESULTS) break;
      resultOrder.shift();
      results.delete(oldestId);
    }
  }

  /** Reservations are stored flat; the result rides alongside from memory. */
  function withResult(reservation) {
    if (!reservation) return reservation;
    return { ...reservation, result: results.get(reservation.id) ?? null };
  }

  return {
    resolveSession(token) {
      if (!token) return null;
      return state.sessions.get(token) ?? null;
    },

    issueSession(token, { subjectId, plan = 'studio', balance }) {
      state.sessions.set(token, { subjectId, plan });
      if (balance !== undefined && !state.balances.has(subjectId)) state.balances.set(subjectId, balance);
      persist();
      return { token, subjectId, plan, balance: state.balances.get(subjectId) ?? 0 };
    },

    getBalance(subjectId) {
      return state.balances.get(subjectId) ?? 0;
    },

    findReservation(requestId) {
      const id = state.reservationIdByRequestId.get(requestId);
      return id ? withResult(state.reservationsById.get(id)) : null;
    },

    reserve({ subjectId, requestId, cost }) {
      const existingId = state.reservationIdByRequestId.get(requestId);
      if (existingId) {
        const existing = state.reservationsById.get(existingId);
        if (existing.subjectId !== subjectId) throw errors.unauthenticated();
        return withResult(existing);
      }

      const balance = state.balances.get(subjectId) ?? 0;
      if (balance < cost) throw errors.quotaExhausted(balance);

      state.balances.set(subjectId, balance - cost);
      const reservation = {
        id: `res_${state.nextId++}`,
        requestId,
        subjectId,
        cost,
        state: 'reserved',
        balanceAfter: balance - cost,
        reopens: 0,
      };
      state.reservationsById.set(reservation.id, reservation);
      state.reservationIdByRequestId.set(requestId, reservation.id);
      persist();
      return withResult(reservation);
    },

    commit(reservationId, result = null) {
      const reservation = state.reservationsById.get(reservationId);
      if (!reservation) throw errors.missingRequestId();
      if (reservation.state === 'reserved') {
        reservation.state = 'committed';
        reservation.committedAt = now();
        results.set(reservation.id, result);
        resultOrder.push(reservation.id);
        pruneResults();
        persist();
      }
      return withResult(reservation);
    },

    reopenForRegeneration(reservationId) {
      const reservation = state.reservationsById.get(reservationId);
      if (!reservation) return false;
      if (reservation.state !== 'committed' || results.get(reservation.id)) return false;
      if ((reservation.reopens ?? 0) >= MAX_REOPENS) return false;

      reservation.reopens = (reservation.reopens ?? 0) + 1;
      reservation.state = 'reserved';
      persist();
      return true;
    },

    release(reservationId) {
      const reservation = state.reservationsById.get(reservationId);
      if (!reservation) return null;
      if ((reservation.reopens ?? 0) > 0) return withResult(reservation);
      if (reservation.state === 'reserved') {
        reservation.state = 'released';
        const balance = state.balances.get(reservation.subjectId) ?? 0;
        state.balances.set(reservation.subjectId, balance + reservation.cost);
        reservation.balanceAfter = balance + reservation.cost;
        state.reservationIdByRequestId.delete(reservation.requestId);
        persist();
      }
      return withResult(reservation);
    },

    _debug() {
      return {
        balances: new Map(state.balances),
        reservations: [...state.reservationsById.values()].map(withResult),
      };
    },
  };
}

function load(path) {
  const empty = {
    balances: new Map(),
    sessions: new Map(),
    reservationsById: new Map(),
    reservationIdByRequestId: new Map(),
    nextId: 1,
  };

  if (!existsSync(path)) return empty;

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // A corrupt ledger must not silently reset every balance to zero.
    throw new Error(`Entitlement store at ${path} is not valid JSON. Refusing to start with an unreadable ledger.`);
  }

  if (parsed?.version !== SCHEMA_VERSION) {
    throw new Error(`Entitlement store at ${path} has version ${parsed?.version}, expected ${SCHEMA_VERSION}.`);
  }

  const reservationsById = new Map();
  const reservationIdByRequestId = new Map();
  let highestId = 0;

  for (const reservation of parsed.reservations ?? []) {
    reservationsById.set(reservation.id, { ...reservation, result: null });
    // Released reservations are not idempotency keys any more: a genuine retry
    // of refunded work should be allowed to charge again.
    if (reservation.state !== 'released') reservationIdByRequestId.set(reservation.requestId, reservation.id);
    const numeric = Number(String(reservation.id).replace(/^res_/, ''));
    if (Number.isFinite(numeric)) highestId = Math.max(highestId, numeric);
  }

  return {
    balances: new Map(Object.entries(parsed.balances ?? {})),
    sessions: new Map(Object.entries(parsed.sessions ?? {})),
    reservationsById,
    reservationIdByRequestId,
    nextId: highestId + 1,
  };
}
