import { defineConfig } from "vitest/config";

// Many tests run dozens of real git commands, and starting a program on Windows is slow.
// Every event is flushed to disk before the next step, which can take over a second on a busy CI
// machine: longer than a poll waits by default.
export default defineConfig({ test: { testTimeout: 30_000, expect: { poll: { timeout: 15_000 } } } });
