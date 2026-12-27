import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// GitHub Pages project sites live under /<repo>/. The deploy workflow sets
// VITE_BASE_PATH; local development falls back to root.
export default defineConfig(() => ({
  base: process.env.VITE_BASE_PATH || '/',
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1400,
  },
  // @anaralabs/lector-engine publishes its own PDFium wasm + module workers
  // through Vite-only ?url imports; pre-bundling would break those URLs.
  worker: {
    format: 'es' as const,
  },
  optimizeDeps: {
    exclude: ['@anaralabs/lector-engine'],
  },
}));
