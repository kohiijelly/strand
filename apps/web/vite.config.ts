import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      // Proxy API calls to FastAPI during dev so the frontend can call /process
      // without worrying about CORS.
      '/process': 'http://localhost:8000',
      '/jobs': 'http://localhost:8000',
      '/tracks': 'http://localhost:8000',
    },
  },
});
