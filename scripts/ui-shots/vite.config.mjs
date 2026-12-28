// The dev server of the screenshot lab. It is separate from the root vite.config.ts on purpose: the
// production build has one entry (the root index.html) and never sees this folder.
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig({
  root: here,
  configFile: false,
  cacheDir: `${here}node_modules/.vite`,
  plugins: [svelte({ configFile: `${root}svelte.config.js` })],
  clearScreen: false,
  logLevel: "warn",
  server: { host: "127.0.0.1", port: Number(process.env.MYPASS_SHOTS_PORT ?? 1431), strictPort: true, hmr: false, watch: null, fs: { allow: [root] } },
});
