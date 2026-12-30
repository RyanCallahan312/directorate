import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Why: the bundle test runs a real Vite build and a Node subprocess.
    testTimeout: 60_000,
  },
});
