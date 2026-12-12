---
name: review
description: Run a Directorate code review in OpenCode or recheck a previous Directive after fixes. Do not use for editing code or configuring The Directorate.
disable-model-invocation: true
argument-hint: "[--scope branch|local|repository] [focus, mode, or panel] | --recheck [seal]"
---

Run the requested review with `mcp__plugin_directorate_directorate__directorate_review`.

1. For a new review, pass the absolute Git repository or worktree path as `directory`. Pass the arguments below as `request`, omitting it when empty to use the configured defaults. For `--recheck` of the last Directive, pass its OpenCode `session` and the request instead.
2. While the review is running, call the tool again with **only** the returned `session`. Repeating the request sends another command. Keep the reviewed files unchanged so the snapshot stays current.
3. If OpenCode asks a question, ask the user and send their answer as `request` with the same `session`. If the tool loses contact and gives a session to resume, use that session alone. Report other failures to the user.
4. Relay the Directive verbatim, starting with its verdict and status lines. Never present a partial or stale Directive as clean.

Review arguments: $ARGUMENTS
