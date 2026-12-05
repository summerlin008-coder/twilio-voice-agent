import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Supports both root local preview (/) and GitHub Pages subpath builds via VITE_BASE
export default defineConfig({
  base: process.env.VITE_BASE ?? './',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8788',
      '/twiml': 'http://127.0.0.1:8788',
      '/health': 'http://127.0.0.1:8788',
      '/ws': {
        target: 'ws://127.0.0.1:8788',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
