# The Directorate for Claude Code

Run `/directorate:review` in Claude Code to have OpenCode review your changes and return the Directive, The Directorate's final report.

## Install

1. [Install The Directorate in OpenCode](https://github.com/RyanCallahan312/directorate/tree/main/packages/opencode-directorate#install) and confirm `/directorate-review` works there with the background service enabled.
2. Make sure Node.js 22 or later, `npx`, and `opencode` are on Claude Code's `PATH`. If needed, set `DIRECTORATE_OPENCODE_BIN` to the absolute path of `opencode` before launching Claude Code.
3. In Claude Code, run:

   ```text
   /plugin marketplace add RyanCallahan312/directorate
   /plugin install directorate@directorate
   /reload-plugins
   ```

Check `/mcp` for `plugin:directorate:directorate`. On first use, `npx` downloads `@rc312/claude-directorate`, the plugin's MCP server.

## Use

```text
/directorate:review
/directorate:review --profile iterate --scope local
/directorate:review PR #123 with the standard profile with one model, focused on migration safety
/directorate:review --recheck
```

With no arguments, the review uses your OpenCode defaults. When you describe a review goal, the Liaison uses your configured profile descriptions to choose a clear match. An explicit `--profile` takes priority. Claude can also choose The Directorate for requests like “Check this branch for regressions” or for an independent check of a risky change. Answer follow-up questions in Claude Code.

Watch **Directorate review (Claude Code)** in OpenCode. Reviews typically take 10 to 60 minutes. The `directorate_review` tool waits up to four minutes per call, then Claude continues with the same session. Keep the reviewed files unchanged while it runs. Stopping Claude's wait leaves the review running; stop it in OpenCode to cancel it.

## Local development

To test before publishing, [build and launch from the checkout](https://github.com/RyanCallahan312/directorate#dogfood-in-claude-code). `DIRECTORATE_MCP_PACKAGE` selects the local package directory for `npx` instead of the npm release.
