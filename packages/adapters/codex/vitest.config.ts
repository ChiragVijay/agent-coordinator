import { defineConfig } from "vitest/config";

// Many tests run dozens of real git commands, and starting a program on Windows is slow.
export default defineConfig({ test: { testTimeout: 30_000 } });
