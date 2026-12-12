import { testBundle } from "@rc312/directorate-mcp/test";

import manifest from "../package.json" with { type: "json" };

testBundle(
  import.meta.dirname,
  manifest.bin["claude-directorate"],
  "Directorate review (Claude Code)"
);
