# The Directorate for Antigravity

Run `/directorate-review` in Antigravity to have OpenCode review your changes and return the Directive, The Directorate's final report.

## Install

1. [Install The Directorate in OpenCode](https://github.com/RyanCallahan312/directorate/tree/main/packages/opencode-directorate#install) and confirm `/directorate-review` works there with the background service enabled.
2. Make sure Node.js 22 or later, `npx`, and `opencode` are on Antigravity's `PATH`. If needed, set `DIRECTORATE_OPENCODE_BIN` to the absolute path of `opencode` in your environment or MCP server configuration.
3. Install the plugin with the Antigravity CLI (installed plugins sync automatically with the Antigravity App):

   ```sh
   agy plugin install https://github.com/RyanCallahan312/directorate/tree/main/plugins/antigravity-directorate
   ```

Check `/mcp` in the Antigravity CLI or **Plugins > Installed** in the Antigravity App for the `directorate` MCP server. On first use, `npx` downloads `@rc312/antigravity-directorate`, the plugin's MCP server.

## Use

```text
/directorate-review
/directorate-review --profile iterate --scope local
/directorate-review PR #123 with the standard profile with one model, focused on migration safety
/directorate-review --recheck
```

With no arguments, the review uses your OpenCode defaults. When you describe a review goal, the Liaison uses your configured profile descriptions to choose a clear match. An explicit `--profile` takes priority. Antigravity can also choose The Directorate for requests like “Check this branch for regressions” or for an independent check of a risky change. Answer follow-up questions in Antigravity.

Watch **Directorate review (Antigravity)** in OpenCode. Reviews typically take 10 to 60 minutes. The `directorate_review` tool waits up to four minutes per call, then Antigravity continues with the same session. Keep the reviewed files unchanged while it runs. Stopping Antigravity's wait leaves the review running; stop it in OpenCode to cancel it.

## More options

See [`packages/antigravity-directorate`](https://github.com/RyanCallahan312/directorate/tree/main/packages/antigravity-directorate) for manual `~/.gemini/config/mcp_config.json` setup, `DIRECTORATE_OPENCODE_BIN`, and local development instructions.
