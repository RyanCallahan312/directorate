import { defineConfig } from "vite";

export const BUNDLE = "codex-directorate.js";

/** Bundles the server and everything it imports into one file that Node runs with no install step. */
export default defineConfig({
  build: {
    copyPublicDir: false,
    // Why: a server build is not minified by default; the published file is smaller minified.
    minify: true,
    rolldownOptions: {
      output: {
        banner: "#!/usr/bin/env node",
        codeSplitting: false,
        comments: false,
        entryFileNames: BUNDLE,
      },
    },
    ssr: "src/main.ts",
    target: "node22",
  },
  // Why: a server build leaves packages external by default; the bundle must carry every dependency.
  ssr: { noExternal: true },
});
