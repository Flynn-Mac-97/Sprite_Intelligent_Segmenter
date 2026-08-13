import http from 'node:http';
import { DEFAULT_MODEL, hasEnvApiKey, regenerateWithOpenAI } from './openrouter-core.mjs';

// Local BYO-key bridge. The hosted service deliberately does not set this.
process.env.SPRITE_ALLOW_CLIENT_KEY ??= '1';

const PORT = Number(process.env.SPRITE_API_PORT ?? 8787);

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      sendCors(res, 204, req);
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      sendJson(req, res, 200, { ok: true, provider: 'openai', model: DEFAULT_MODEL, hasKey: hasEnvApiKey() });
      return;
    }

    if (req.method === 'POST' && req.url === '/api/regenerate') {
      const body = await readJson(req);
      const result = await regenerateWithOpenAI(body);
      sendJson(req, res, 200, result);
      return;
    }

    sendJson(req, res, 404, { error: 'Not found' });
  } catch (error) {
    sendJson(req, res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Sprite regeneration API listening on http://127.0.0.1:${PORT}`);
});

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 30_000_000) {
        req.destroy();
        reject(new Error('Request body is too large.'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(req, res, status, payload) {
  sendCors(res, status, req, {
    'Content-Type': 'application/json',
  });
  res.end(JSON.stringify(payload));
}

function sendCors(res, status, req, headers = {}) {
  const origin = req?.headers?.origin;
  const allowedOrigin = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin ?? '')
    ? origin
    : 'http://127.0.0.1:5173';

  res.writeHead(status, {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...headers,
  });
}
