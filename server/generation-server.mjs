/**
 * Hosted-shape generation service.
 *
 * This is the deployment target from TARGET.md: a subscription token service
 * that routes shared image models through our own server. It deliberately does
 * NOT set SPRITE_ALLOW_CLIENT_KEY, so a browser-supplied provider key is a hard
 * 400 rather than an ignored field.
 *
 *   POST /api/generate   Authorization: Bearer <session>   { requestId, sprite, ... }
 *   GET  /api/session    Authorization: Bearer <session>   -> balance + plan
 *   GET  /health
 *
 * Sprite bytes live in memory for the length of the request and are never
 * written to disk. The entitlement ledger IS persisted — debit records and
 * session metadata only — because idempotency that dies with the process would
 * let a restart charge the same requestId twice. See service/durableStore.mjs,
 * which keeps image payloads out of the file deliberately and has a test that
 * fails if any ever reach it.
 */

import http from 'node:http';
import { regenerateWithOpenAI } from './openrouter-core.mjs';
import { randomUUID } from 'node:crypto';
import { createMemoryStore } from './service/entitlements.mjs';
import { createDurableStore } from './service/durableStore.mjs';
import { createGenerationHandler } from './service/generate.mjs';
import { createRateLimiter } from './service/rateLimit.mjs';
import { ServiceError, toServiceError } from './service/errors.mjs';

const PORT = Number(process.env.SPRITE_GENERATION_PORT ?? 8788);
const MAX_BODY_BYTES = 30_000_000;

/**
 * Entitlements are durable by default: idempotency that dies with the process
 * is not idempotency, and a restart that lets the same requestId charge twice is
 * TARGET.md outcome 3's stated fail condition. Set SPRITE_STORE=memory only for
 * throwaway experiments where losing the ledger is the point.
 */
const store =
  process.env.SPRITE_STORE === 'memory'
    ? createMemoryStore({
        seed: {
          sessions: { 'dev-session': { subjectId: 'dev-user', plan: 'studio' } },
          balances: { 'dev-user': Number(process.env.SPRITE_DEV_TOKENS ?? 100) },
        },
      })
    : createDurableStore({ path: process.env.SPRITE_STORE_PATH ?? '.data/entitlements.json' });

// Seeding is idempotent: issueSession only sets a balance for a subject that has
// none, so a restart never tops anybody back up.
store.issueSession('dev-session', {
  subjectId: 'dev-user',
  balance: Number(process.env.SPRITE_DEV_TOKENS ?? 100),
});

const rateLimiter = createRateLimiter();

const handleGenerate = createGenerationHandler({
  store,
  rateLimiter,
  callProvider: (body, options) => regenerateWithOpenAI(body, '', options),
});

/**
 * Local stand-in for the subscription system's sign-in. Off unless explicitly
 * enabled, and it issues one of OUR session tokens — never a provider key.
 */
const DEV_LOGIN_ENABLED = process.env.SPRITE_DEV_LOGIN === '1';

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return sendCors(res, 204, req);

    if (req.method === 'GET' && req.url === '/health') {
      return sendJson(req, res, 200, { ok: true, acceptsClientKey: false });
    }

    if (req.method === 'GET' && req.url === '/api/session') {
      const session = store.resolveSession(bearer(req.headers.authorization));
      if (!session) throw new ServiceError('unauthenticated', 401, 'No valid session was presented.', 'Sign in, then retry.');
      return sendJson(req, res, 200, {
        plan: session.plan,
        balance: store.getBalance(session.subjectId),
      });
    }

    if (req.method === 'POST' && req.url === '/api/session/dev') {
      if (!DEV_LOGIN_ENABLED) {
        throw new ServiceError(
          'dev_login_disabled',
          404,
          'Development sign-in is not enabled on this server.',
          'Sign in through the subscription system, or start the service with SPRITE_DEV_LOGIN=1 locally.',
        );
      }
      const token = `dev_${randomUUID()}`;
      const session = store.issueSession(token, {
        subjectId: `dev-${token.slice(4, 12)}`,
        balance: Number(process.env.SPRITE_DEV_TOKENS ?? 100),
      });
      return sendJson(req, res, 200, { token: session.token, plan: session.plan, balance: session.balance });
    }

    if (req.method === 'POST' && req.url === '/api/generate') {
      const body = await readJson(req);
      const result = await handleGenerate({ headers: req.headers, body });
      return sendJson(req, res, 200, result);
    }

    return sendJson(req, res, 404, { error: { code: 'not_found', message: 'Unknown route.', next: 'Check the URL.' } });
  } catch (error) {
    const serviceError = toServiceError(error);
    sendJson(req, res, serviceError.status, serviceError.toJSON());
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Sprite generation service listening on http://127.0.0.1:${PORT}`);
  console.log('Browser-supplied provider keys are rejected. Dev session token: "dev-session".');
});

function bearer(raw) {
  const match = /^Bearer\s+(.+)$/i.exec(String(raw ?? '').trim());
  return match ? match[1].trim() : '';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) {
        req.destroy();
        reject(new ServiceError('payload_too_large', 413, 'The request body exceeded 30 MB.', 'Send fewer or smaller style references.'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new ServiceError('invalid_json', 400, 'The request body was not valid JSON.', 'Retry; if it persists, reload the app.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(req, res, status, payload) {
  sendCors(res, status, req, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sendCors(res, status, req, headers = {}) {
  const origin = req?.headers?.origin;
  const allowed = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin ?? '') ? origin : 'http://127.0.0.1:5173';
  res.writeHead(status, {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    ...headers,
  });
  if (status === 204) res.end();
}
