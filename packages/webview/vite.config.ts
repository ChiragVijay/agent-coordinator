import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const code = fileURLToPath(new URL("src/components/code.ts", import.meta.url));

// Builds straight into the extension's media folder with stable file names,
// so the extension host can reference index.js / index.css directly.
export default defineConfig({
  plugins: [react()],
  base: "./",
  resolve: {
    alias: [
      // Only the languages and themes that the app offers, in place of all that the diff library knows.
      { find: /^(shiki\/langs|@pierre\/theming\/themes)$/, replacement: code },
      // Its other ways to colour code are never used.
      { find: /^(\.\/backends\/highlights\.js|@pierre\/highlights\/themes\/loader|shiki\/engine\/oniguruma|shiki\/wasm)$/, replacement: code },
    ],
  },
  // A small DOM in plain Node, so the tests need no browser.
  test: {
    environment: "happy-dom",
    expect: { poll: { timeout: 4_000 } },
    // So that the aliases above hold in the tests too, and diffs are drawn there with what ships.
    server: { deps: { inline: [/@pierre\/diffs/] } },
  },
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
