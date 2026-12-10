import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * Dedicated classic-script IIFE build for `dist/content.js`.
 * Chrome Manifest V3 executes content scripts as non-module classic scripts, so
 * all dependencies must be inlined with zero `import`/`export` statements.
 */
export default defineConfig({
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: resolve(__dirname, "src/content.ts"),
      name: "LegalPrivacyShieldContent",
      formats: ["iife"],
      fileName: () => "content.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
