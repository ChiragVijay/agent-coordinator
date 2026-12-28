import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Builds straight into the extension's media folder with stable file names,
// so the extension host can reference index.js / index.css directly.
export default defineConfig({
  plugins: [react()],
  base: "./",
  // A small DOM in plain Node, so the tests need no browser.
  test: { environment: "happy-dom", expect: { poll: { timeout: 4_000 } } },
  build: {
    outDir: "../extension/media/webview",
    emptyOutDir: true,
    cssCodeSplit: false,
    // The licences of what is bundled, shipped next to it.
    license: { fileName: "licenses.md" },
    // The preload links would lack the nonce that the page's policy asks for.
    modulePreload: false,
    rolldownOptions: {
      input: "src/main.tsx",
      output: {
        entryFileNames: "index.js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "index[extname]",
      },
    },
  },
});
