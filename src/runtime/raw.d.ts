// Scenes import source files as text, e.g. a repo file for a CodePanel:
//   import source from '../repo/src/cache.ts?raw';
// The renderer (scripts/bundle.ts) and the player (Vite) both load `?raw` imports as strings.
declare module '*?raw' {
  const text: string;
  export default text;
}
