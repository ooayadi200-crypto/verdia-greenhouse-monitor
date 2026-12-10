import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: Vite serves the app on 5183 and proxies the API (including the SSE stream) to the backend.
// Production: `vite build` writes web/dist, which the backend serves itself.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5183,
    strictPort: true,
    proxy: {
      '/api': { target: process.env.API_URL ?? 'http://localhost:4100', changeOrigin: false },
      '/healthz': process.env.API_URL ?? 'http://localhost:4100',
    },
  },
  build: { sourcemap: false, chunkSizeWarningLimit: 900 },
});
