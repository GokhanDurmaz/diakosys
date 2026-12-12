import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The API the dev server proxies `/api` to.
 *
 * `DIAKOSYS_API_URL` is an escape hatch for a second API instance (an
 * integration test, or a developer running the backend on another port). It
 * must point at the same process the backend was started with; if it points at
 * an old instance, every endpoint the old build does not register answers 404
 * and the 404 looks like a frontend problem because it arrives on port 5173.
 */
const apiProxyTarget = process.env.DIAKOSYS_API_URL ?? 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
