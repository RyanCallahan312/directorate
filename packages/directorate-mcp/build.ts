import { defineConfig } from "vite";

export const THIRD_PARTY_NOTICES = "THIRD-PARTY-NOTICES.md";

/** Bundles the server and everything it imports into one file that Node runs with no install step. */
export const bundleConfig = (filename: string) =>
  defineConfig({
    build: {
      copyPublicDir: false,
      // Why: the standalone bundle embeds Effect and strips inline comments, so ship third-party notices alongside it.
      license: { fileName: THIRD_PARTY_NOTICES },
      // Why: a server build is not minified by default; the published file is smaller minified.
      minify: true,
      rolldownOptions: {
        output: {
          banner: "#!/usr/bin/env node",
          codeSplitting: false,
          comments: false,
          entryFileNames: filename,
        },
      },
      ssr: "src/main.ts",
      target: "node22",
    },
    // Why: a server build leaves packages external by default; the bundle must carry every dependency.
    ssr: { noExternal: true },
  });
