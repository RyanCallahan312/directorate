import { testBundle } from "@rc312/directorate-mcp/test";

import manifest from "../package.json" with { type: "json" };

testBundle(
  import.meta.dirname,
  manifest.bin["antigravity-directorate"],
  "Directorate review (Antigravity)"
);
