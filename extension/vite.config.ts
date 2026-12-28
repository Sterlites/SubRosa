import { resolve } from "node:path";
import { defineConfig } from "vite";
import { getBuildInfo } from "./scripts/build-info.mjs";

const buildInfo = getBuildInfo();

/**
 * Primary MV3 build for the ES-module service worker (`dist/background.js`)
 * and isolated Side Panel (`dist/src/sidepanel/index.html`).
 *
 * The content script (`dist/content.js`) is built separately as a classic IIFE
 * via `vite.content.config.ts` because Chrome MV3 content scripts cannot contain
 * top-level ES module `import` statements.
 */
export default defineConfig({
  base: "./",
  define: {
    __SUBROSA_BUILD_SHA__: JSON.stringify(buildInfo.commit),
    __SUBROSA_BUILD_TIME__: JSON.stringify(buildInfo.builtAt),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        background: resolve(__dirname, "src/background.ts"),
        sidepanel: resolve(__dirname, "src/sidepanel/index.html"),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === "background") {
            return "[name].js";
          }
          return "assets/[name]-[hash].js";
        },
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash].[ext]",
      },
    },
  },
});
