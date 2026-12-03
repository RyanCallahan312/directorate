import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig } from "vite";

export default defineConfig({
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
});
