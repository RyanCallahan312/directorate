import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    ".agents/**",
    // The settings writer owns the layout of this generated file.
    ".opencode/directorate.jsonc",
    // Stored-contract fixtures are the exact bytes Directorate writes; reformatting them would break the round-trip test.
    "packages/opencode-directorate/test/stored/**",
  ],
});
