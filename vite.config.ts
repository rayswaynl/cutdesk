import { defineConfig } from 'vite';

export default defineConfig({
  root: '.',
  publicDir: 'public',
  build: {
    outDir: 'dist/web',
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: { index: 'index.html', matrix: 'matrix.html' },
      output: {
        manualChunks: {
          three: ['three'],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4780',
      '/media': 'http://127.0.0.1:4780',
      '/overlay': 'http://127.0.0.1:4780',
      '/fixtures': 'http://127.0.0.1:4780',
    },
  },
});
