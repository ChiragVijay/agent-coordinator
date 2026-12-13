// Bundles the extension host code into a single CommonJS file.
import * as esbuild from "esbuild";

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");
const tests = process.argv.includes("--tests");

const shared = {
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode"],
  logLevel: "info",
};

// `--tests` builds the tests that run inside VS Code (test/*.test.ts) into out/test.
const ctx = await esbuild.context(
  tests
    ? { ...shared, entryPoints: ["test/*.test.ts"], outdir: "out/test", sourcemap: true }
    : { ...shared, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", sourcemap: !production, minify: production },
);

if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
