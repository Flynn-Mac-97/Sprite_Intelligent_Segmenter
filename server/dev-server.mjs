import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { regenerateWithOpenAI } from './openrouter-core.mjs';

// Local dev only: the legacy UI still pastes a key in the browser. The hosted
// generation service (server/generation-server.mjs) never sets this, so a
// browser-supplied key is rejected there (TARGET.md outcome 3).
process.env.SPRITE_ALLOW_CLIENT_KEY ??= '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const preferredPort = Number(process.env.SPRITE_DEV_PORT ?? 5173);

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'POST' && req.url === '/api/regenerate') {
      const body = await readJsonBody(req);
      const result = await regenerateWithOpenAI(body);
      sendJson(res, 200, result);
      return;
    }

    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const requestUrl = new URL(req.url ?? '/', `http://127.0.0.1:${serverPort}`);
    if (requestUrl.pathname === '/@vendor/jszip.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(`
if (!globalThis.JSZip) {
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/node_modules/jszip/dist/jszip.min.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('Failed to load JSZip'));
    document.head.appendChild(script);
  });
}
export default globalThis.JSZip;
`);
      return;
    }

    const filePath = resolveRequestPath(decodeURIComponent(requestUrl.pathname));
    if (!filePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.ts') {
      const source = fs.readFileSync(filePath, 'utf8')
        .replace(/from\s+['"]jszip['"]/g, "from '/@vendor/jszip.js'");
      const js = ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          useDefineForClassFields: true,
        },
      }).outputText;
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(js);
      return;
    }

    res.writeHead(200, { 'Content-Type': mimeTypes[ext] ?? 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

let serverPort = preferredPort;
listenOnAvailablePort(preferredPort);

function listenOnAvailablePort(port, attemptsLeft = 10) {
  server.once('error', (error) => {
    if (error?.code === 'EADDRINUSE' && attemptsLeft > 0) {
      listenOnAvailablePort(port + 1, attemptsLeft - 1);
      return;
    }

    console.error(error);
    process.exitCode = 1;
  });

  server.listen(port, '127.0.0.1', () => {
    serverPort = port;
    console.log(`Sprite local dev server listening on http://127.0.0.1:${port}`);
    if (port !== preferredPort) {
      console.log(`Port ${preferredPort} was busy, so the server used ${port} instead.`);
    }
  });
}

function resolveRequestPath(pathname) {
  if (pathname === '/') return path.join(root, 'index.html');

  let relative = pathname.replace(/^\/+/, '');
  if (relative.startsWith('src/') && relative.endsWith('.js')) {
    relative = relative.slice(0, -3) + '.ts';
  }

  const filePath = path.resolve(root, relative);
  if (!filePath.startsWith(root)) return null;
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
  return filePath;
}

function readJsonBody(req) {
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

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}
