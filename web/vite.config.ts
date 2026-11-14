import path from 'node:path';
import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

// The Storyboard Studio web app. It talks to the agent through the Temporal agent harness API
// (proxied below) and to each session's studio runtime (in its Modal sandbox) directly.
const HARNESS = process.env.STUDIO_HARNESS_URL ?? 'http://localhost:8000';

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  resolve: {
    alias: {'@studio': path.resolve(import.meta.dirname, '../src')},
    dedupe: ['react', 'react-dom'],
  },
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    fs: {allow: [path.resolve(import.meta.dirname, '..')]},
    proxy: {'/api': {target: HARNESS, changeOrigin: true}},
  },
});
