import { isBuiltin } from "node:module";

import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig } from "vite";

const tuiExternal = (source: string) =>
  source === "effect" ||
  source.startsWith("effect/") ||
  source === "@opencode/plugin" ||
  source.startsWith("@opencode/plugin/") ||
  isBuiltin(source);

export default defineConfig(({ mode }) => {
  if (mode === "tui") {
    return {
      build: {
        emptyOutDir: false,
        lib: {
          entry: "src/tui.ts",
          fileName: () => "tui.js",
          formats: ["es"],
        },
        outDir: "dist",
        rolldownOptions: {
          external: tuiExternal,
          output: {
            codeSplitting: false,
          },
        },
      },
    };
  }

  return {
    plugins: [
      gui({ entry: "src/gui.ts" }),
      {
        name: "opencode-gui-vite8",
        config(config) {
          // OpenCode 2.4.2 requests a single GUI bundle using the Rollup option.
          const output = config.build?.rolldownOptions?.output;

          if (output && !Array.isArray(output) && output.inlineDynamicImports) {
            delete output.inlineDynamicImports;
            output.codeSplitting = false;
          }
        },
      },
    ],
  };
});
