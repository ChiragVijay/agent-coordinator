import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Builds straight into the extension's media folder with stable file names,
// so the extension host can reference index.js / index.css directly.
export default defineConfig({
  plugins: [react()],
  base: "./",
  // A small DOM in plain Node, so the tests need no browser.
  test: { environment: "happy-dom" },
  build: {
    outDir: "../extension/media/webview",
    emptyOutDir: true,
    cssCodeSplit: false,
    rolldownOptions: {
      input: "src/main.tsx",
      output: {
        entryFileNames: "index.js",
        chunkFileNames: "[name].js",
        assetFileNames: "index[extname]",
      },
    },
  },
});
