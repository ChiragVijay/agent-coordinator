import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Builds straight into the extension's media folder with stable file names,
// so the extension host can reference index.js / index.css directly.
export default defineConfig({
  plugins: [react()],
  base: "./",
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
