# The Directorate for Antigravity

Run [The Directorate](https://github.com/RyanCallahan312/directorate/tree/main/packages/opencode-directorate), an evidence-gated code review, from the Antigravity App, the Antigravity CLI (`agy`), Antigravity IDE, or Antigravity IDE extensions.

This package is an MCP server with one tool, `directorate_review`. The tool sends `/directorate-review` to your OpenCode and returns the Directive, the review's final report. Antigravity does not imitate the review: OpenCode seals the change, reads every region in scope, verifies each finding in a separate session, and files the report.

## Requirements

- [OpenCode](https://opencode.ai) with [`@rc312/opencode-directorate`](https://github.com/RyanCallahan312/directorate/tree/main/packages/opencode-directorate#install) installed and its background service on (the default). Run `/directorate-review` in OpenCode once to confirm the setup.
- Node.js 22 or later.
- `opencode` and `npx` on the `PATH` that Antigravity starts MCP servers with.

## Install

### As an Antigravity plugin

Install the plugin with the Antigravity CLI (it syncs with the Antigravity App):

```sh
agy plugin install https://github.com/RyanCallahan312/directorate/tree/main/plugins/antigravity-directorate
```

The plugin bundles the `directorate-review` skill (`/directorate-review`) and the `directorate` MCP server configuration. See [`plugins/antigravity-directorate`](https://github.com/RyanCallahan312/directorate/tree/main/plugins/antigravity-directorate) for plugin details.

### As an MCP server

Add the server to `~/.gemini/config/mcp_config.json` (shared across the Antigravity App, CLI, and IDE) or `<workspace>/.agents/mcp_config.json` for a single repository:

```json
{
  "mcpServers": {
    "directorate": {
      "command": "npx",
      "args": ["-y", "@rc312/antigravity-directorate@latest"],
      "timeoutSeconds": 300,
      "tools": {
        "directorate_review": {
          "eager": true
        }
      }
    }
  }
}
```

One call waits up to 4 minutes for the review, while Antigravity's default per-tool-call timeout is 180 seconds, so keep `timeoutSeconds` at `300` or more. Marking `directorate_review` as `eager` exposes the single tool directly without an extra schema read.

## Use

Antigravity can choose The Directorate for a code review or an independent check of a risky change. With the plugin installed, you can also invoke `/directorate-review`, or ask for it by name:

```text
Check my local changes for regressions.
Run a Directorate review of PR #123 with the standard profile with one model, focused on migration safety.
Re-check the last Directive after my fixes.
```

Antigravity calls `directorate_review` with these arguments:

| Argument | Meaning |
| --- | --- |
| `directory` | Absolute path of the Git repository or worktree to review. Required to start a review. |
| `request` | What you would type after `/directorate-review`: a target, a focus, `--profile <name>`, one model or a panel, `--scope staged\|unstaged\|local\|committed\|branch\|repository\|name`, `--path`, `--exclude`, `--include-untracked`, `--since-last-review`, or `--recheck`. Omit it to review with your configured defaults. |
| `session` | The OpenCode session an earlier call named. With `request`, it sends a follow-up to the same session: an answer, or `--recheck`. |
| `after` | Previous message ID. When the tool returns it, pass it back with `session` and no `request` so the previous reply cannot be mistaken for a new one. |

A review takes 10 to 60 minutes, longer than one tool call may run. Each call waits up to 4 minutes. To keep waiting, Antigravity calls the tool again with the exact continuation arguments from the last call.

The review runs in OpenCode, in a session titled **Directorate review (Antigravity)**. You can watch it there. It continues when Antigravity stops waiting, so stop it in OpenCode if you no longer want it. Do not edit the reviewed files while it runs: an edit after the snapshot makes the Directive stale.

If you give a review goal without a profile, the OpenCode Liaison uses your profile descriptions to choose a clear match and falls back to the configured default. Use `--profile <name>` to choose explicitly.

The tool cannot show OpenCode's question dialogs. With no `request`, it asks for your configured defaults (`/directorate-configure` in OpenCode) instead of the profile and panel prompt. When the review needs an answer, it replies with the question, and Antigravity sends your answer to the same session.

## Settings

Set `DIRECTORATE_OPENCODE_BIN` in the server's `env` when `opencode` is not on its `PATH`:

```json
{
  "mcpServers": {
    "directorate": {
      "command": "npx",
      "args": ["-y", "@rc312/antigravity-directorate@latest"],
      "env": {
        "DIRECTORATE_OPENCODE_BIN": "/absolute/path/to/opencode"
      },
      "timeoutSeconds": 300,
      "tools": {
        "directorate_review": {
          "eager": true
        }
      }
    }
  }
}
```

## How it works

Every read and write is one `opencode api` call to OpenCode's background service. The tool creates a session in the directory, runs the `directorate-review` command in it, and polls until the session, its subagents, and their queued work are all quiet. While it waits, it declines any question the review or a running subagent asks, with an instruction to put the question in the reply. It then returns what the session said since the prompt. It starts no OpenCode server of its own, so the one server that runs The Directorate keeps its lease.

## Development

From this directory, with the repository's dependencies installed:

```sh
bun run test        # run the bundled server under Node against a scripted opencode
bun run typecheck
bun run build       # dist/antigravity-directorate.js: one file with no runtime dependencies
```

To try a local build in Antigravity, point `~/.gemini/config/mcp_config.json` (or `.agents/mcp_config.json`) at the bundle:

```json
{
  "mcpServers": {
    "directorate": {
      "command": "node",
      "args": [
        "/absolute/path/to/directorate/packages/antigravity-directorate/dist/antigravity-directorate.js"
      ],
      "timeoutSeconds": 300,
      "tools": {
        "directorate_review": {
          "eager": true
        }
      }
    }
  }
}
```
