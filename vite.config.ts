import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // Scenes the agent writes import these. Pre-bundle them up front: a dependency discovered later
    // makes Vite reload the whole page.
    include: ['remotion', '@remotion/player', '@remotion/shapes', '@remotion/paths', '@remotion/noise', 'remotion/no-react'],
    // Already ESM and split per font, so serve it as is instead of discovering each font the agent picks.
    exclude: ['@remotion/google-fonts'],
  },
  server: {
    // Vite does not watch projects/: the server reloads changed scenes itself (see server/index.ts),
    // so an agent edit never triggers Vite's hot reload or a full page reload.
    watch: {ignored: ['**/projects/**']},
  },
});
