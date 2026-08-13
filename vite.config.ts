import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

/**
 * Dev-only bridge to the generation service.
 *
 * This lives in a real plugin `configureServer` hook. The previous config
 * declared `configureServer` inside `server`, where Vite never calls it, so the
 * endpoint silently 404'd under `dev:vite`.
 */
/**
 * The pre-migration UI still contains a browser-held API-key field. It stays
 * reachable in dev at /legacy.html for reference, but it must never reach a
 * build artifact: `dist/` is what the Pages workflow publishes, and a shipped
 * key input is TARGET.md outcome 3's stated fail condition. `rollupOptions.input`
 * therefore lists only the React entry, and CI greps `dist/**` for key strings.
 */
function regenerateApi(): Plugin {
  return {
    name: 'sprite-segmenter-regenerate-api',
    configureServer(server) {
      server.middlewares.use('/api/regenerate', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        try {
          const body = await readJsonBody(req);
          const { regenerateWithOpenAI } = await import('./server/openrouter-core.mjs');
          const result = await regenerateWithOpenAI(body);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(result));
        } catch (error) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      });
    },
  };
}

export default defineConfig({
  root: '.',
  publicDir: 'public',
  plugins: [react(), regenerateApi()],
  build: {
    outDir: 'dist',
    target: 'es2022',
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
      },
    },
  },
  worker: {
    format: 'es',
  },
  server: {
    open: true,
    proxy: {
      // The metered service runs as its own process (npm run dev:service, port
      // 8788). Proxying it under the app's origin means the browser calls
      // same-origin paths in dev exactly as it will in production, so the
      // session and generation paths are exercised rather than theoretical.
      '/api/generate': { target: 'http://127.0.0.1:8788', changeOrigin: true },
      '/api/session': { target: 'http://127.0.0.1:8788', changeOrigin: true },
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.{ts,mjs}'],
  },
} as Parameters<typeof defineConfig>[0] & { test: unknown });

function readJsonBody(req: import('node:http').IncomingMessage): Promise<unknown> {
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
