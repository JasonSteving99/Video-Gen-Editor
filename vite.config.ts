import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // Scenes the agent writes import these; pre-bundling them avoids page reloads when a scene first loads.
    include: ['remotion', '@remotion/player', '@remotion/shapes', '@remotion/paths', '@remotion/noise'],
  },
  server: {
    watch: {ignored: ['**/projects/*/renders/**', '**/projects/*/media/**', '**/projects/*/.render/**']},
  },
});
