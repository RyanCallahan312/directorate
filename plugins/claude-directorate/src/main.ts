import { runServer } from "@rc312/directorate-mcp";

import manifest from "../package.json" with { type: "json" };

runServer({
  sessionTitle: "Directorate review (Claude Code)",
  version: manifest.version,
});
