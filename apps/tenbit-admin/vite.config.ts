import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxies /api to the running `tenbit serve` instance
// (default port 8788) so you can develop the UI against the real backend.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5188,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
