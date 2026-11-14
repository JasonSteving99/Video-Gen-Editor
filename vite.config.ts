import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

// The studio runtime's Vite (server/index.ts): serves the player page (index.html) inside the session's
// sandbox. The web app has its own config in web/.
export default defineConfig({
  plugins: [react()],
  resolve: {
    // Scenes live outside this root (on the volume), where walking up never reaches node_modules:
    // resolve the packages they import from here, as one copy shared with the player.
    dedupe: ['react', 'react-dom', 'remotion', '@remotion/player', '@remotion/shapes', '@remotion/paths', '@remotion/noise', '@remotion/google-fonts'],
  },
  optimizeDeps: {
    // Scenes the agent writes import these. Pre-bundle them up front: a dependency discovered later
    // makes Vite reload the whole page.
    include: ['remotion', '@remotion/player', '@remotion/shapes', '@remotion/paths', '@remotion/noise', 'remotion/no-react'],
    // Already ESM and split per font, so serve it as is instead of discovering each font the agent picks.
    exclude: ['@remotion/google-fonts'],
  },
  server: {
    // Served through the sandbox's Modal tunnel, whose hostname varies per sandbox.
    allowedHosts: true,
    // Vite does not watch the project: the server reloads changed scenes itself (see server/index.ts),
    // so an agent edit never triggers Vite's hot reload or a full page reload. web/ has its own server.
    watch: {ignored: ['**/projects/**', '**/web/**', '**/agent/**']},
  },
});
