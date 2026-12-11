import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
            return 'react-vendor';
          }
          if (/[\\/]node_modules[\\/](qrcode|dijkstrajs|encode-utf8)[\\/]/.test(id)) {
            return 'qrcode';
          }
        }
      }
    }
  },
  server: {
    port: 5173,
    proxy: {
      '/mcp': 'http://127.0.0.1:3100',
      '/api': 'http://127.0.0.1:3100',
      '/p': 'http://127.0.0.1:3100',
      '/s': 'http://127.0.0.1:3100',
      '/__lingo_overlay.js': 'http://127.0.0.1:3100'
    }
  }
});
