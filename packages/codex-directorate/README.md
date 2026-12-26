# The Directorate for Codex

Run [The Directorate](https://github.com/RyanCallahan312/directorate/tree/main/packages/opencode-directorate), an evidence-gated code review, from the Codex CLI, the Codex IDE extension, or Codex in the ChatGPT desktop app.

This package is an MCP server with one tool, `directorate_review`. The tool sends `/directorate-review` to your OpenCode and returns the Directive, the review's final report. Codex does not imitate the review: OpenCode seals the change, reads every region in scope, verifies each finding in a separate session, and files the report.

## Requirements

- [OpenCode](https://opencode.ai) with [`@rc312/opencode-directorate`](https://github.com/RyanCallahan312/directorate/tree/main/packages/opencode-directorate#install) installed and its background service on (the default). Run `/directorate-review` in OpenCode once to confirm the setup.
- Node.js 22 or later.
- `opencode` and `npx` on the `PATH` that Codex starts MCP servers with.

## Install

### As a Codex plugin

```sh
codex plugin marketplace add RyanCallahan312/directorate
codex plugin add directorate@directorate
```

In the ChatGPT desktop app, restart after adding the marketplace, open the Plugins Directory, choose **The Directorate**, and install the plugin there.

### As an MCP server

Add the server to `~/.codex/config.toml`, which the CLI, the IDE extension, and the desktop app share:

```toml
[mcp_servers.directorate]
command = "npx"
args = ["-y", "@rc312/codex-directorate@latest"]
startup_timeout_sec = 60
tool_timeout_sec = 300
```

One call waits up to 4 minutes for the review, so keep `tool_timeout_sec` at 300 or more. The first start downloads the package, which can outlast the default startup timeout.

## Use

Codex can choose The Directorate for a code review or an independent check of a risky change. You can also ask for it by name.

```text
Check my local changes for regressions.
Run a Directorate review of PR #123 with the standard profile with one model, focused on migration safety.
Re-check the last Directive after my fixes.
```

Codex calls `directorate_review` with these arguments:

| Argument | Meaning |
| --- | --- |
| `directory` | Absolute path of the Git repository or worktree to review. Required to start a review. |
| `request` | What you would type after `/directorate-review`: a target, a focus, `--profile <name>`, one model or a panel, `--scope staged\|unstaged\|local\|committed\|branch\|repository\|name`, `--path`, `--exclude`, `--include-untracked`, `--since-last-review`, or `--recheck`. Omit it to review with your configured defaults. |
| `session` | The OpenCode session an earlier call named. With `request`, it sends a follow-up to the same session: an answer, or `--recheck`. |
| `after` | Previous message ID. When the tool returns it, pass it back with `session` and no `request` so the previous reply cannot be mistaken for a new one. |

A review takes 10 to 60 minutes, longer than one tool call may run. Each call waits up to 4 minutes. To keep waiting, Codex calls the tool again with the exact continuation arguments from the last call.

The review runs in OpenCode, in a session titled **Directorate review (Codex)**. You can watch it there. It continues when Codex stops waiting, so stop it in OpenCode if you no longer want it. Do not edit the reviewed files while it runs: an edit after the snapshot makes the Directive stale.

If you give a review goal without a profile, the OpenCode Liaison uses your profile descriptions to choose a clear match and falls back to the configured default. Use `--profile <name>` to choose explicitly.

The tool cannot show OpenCode's question dialogs. With no `request`, it asks for your configured defaults (`/directorate-configure` in OpenCode) instead of the profile and panel prompt. When the review needs an answer, it replies with the question, and Codex sends your answer to the same session.

## Settings

Set `DIRECTORATE_OPENCODE_BIN` in the server's environment when `opencode` is not on its `PATH`:

```toml
[mcp_servers.directorate.env]
DIRECTORATE_OPENCODE_BIN = "/absolute/path/to/opencode"
```

## How it works

Every read and write is one `opencode api` call to OpenCode's background service. The tool creates a session in the directory, runs the `directorate-review` command in it, and polls until the session, its subagents, and their queued work are all quiet. While it waits, it declines any question the review or a running subagent asks, with an instruction to put the question in the reply. It then returns what the session said since the prompt. It starts no OpenCode server of its own, so the one server that runs The Directorate keeps its lease.

## Development

From this directory, with the repository's dependencies installed:

```sh
bun run test        # run the bundled server under Node against a scripted opencode
bun run typecheck
bun run build       # dist/codex-directorate.js: one file with no runtime dependencies
```

To try a local build in Codex, point the server at the bundle:

```toml
[mcp_servers.directorate]
command = "node"
args = [
  "/absolute/path/to/directorate/packages/codex-directorate/dist/codex-directorate.js",
]
tool_timeout_sec = 300
```
