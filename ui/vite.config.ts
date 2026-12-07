import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

/**
 * `npm run dev:ui` (ADR 0036): Vite serves the UI on 127.0.0.1:5173 and proxies /api and the terminal WebSocket to
 * the desktop app's server on STRAND_COCKPIT_PORT. Start the app from this checkout with the same
 * STRAND_COCKPIT_PORT and STRAND_UI_DEV_URL=http://127.0.0.1:5173: its window loads the page from Vite and sets the
 * key cookie on Vite's origin. The server checks Host and Origin, so the proxy presents itself as the server's own
 * origin; the server's checks do not change.
 */
function cockpitTarget(command: 'serve' | 'build'): string | undefined {
  if (command !== 'serve') return undefined;
  const raw = process.env.STRAND_COCKPIT_PORT;
  const port = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(port >= 1 && port <= 65535)) {
    throw new Error(`npm run dev:ui needs STRAND_COCKPIT_PORT, the port the app's server listens on (1 to 65535), not ${JSON.stringify(raw)}`);
  }
  return `http://127.0.0.1:${port}`;
}

export default defineConfig(({ command }) => {
  const cockpit = cockpitTarget(command);
  return {
    root,
    plugins: [react(), tailwindcss()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: cockpit
        ? {
            '/api': {
              target: cockpit,
              // Host becomes the server's own.
              changeOrigin: true,
              // The terminal stream (/api/terminals/<id>/io) is a WebSocket. Its upgrade request carries the page's
              // Origin too, so it gets the same rewrite as plain requests.
              ws: true,
              configure: (proxy) => {
                proxy.on('proxyReq', (req) => req.getHeader('origin') && req.setHeader('origin', cockpit));
                proxy.on('proxyReqWs', (req) => req.getHeader('origin') && req.setHeader('origin', cockpit));
              },
            },
          }
        : undefined,
    },
    build: { outDir: fileURLToPath(new URL('../dist/ui', import.meta.url)), emptyOutDir: true },
  };
});
