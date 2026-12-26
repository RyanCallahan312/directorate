---
name: review
description: Use The Directorate for code review requests, checking a diff or PR for regressions, assessing merge readiness, or rechecking fixes. Consider it for an independent review of risky changes before handoff.
argument-hint: "[--profile name] [--scope staged|unstaged|local|committed|branch|repository|name] [--path path] [--exclude path] [--include-untracked] [--since-last-review] [focus or panel] | --recheck [seal]"
---

Use `mcp__plugin_directorate_directorate__directorate_review` when review would help, even if the user didn't name The Directorate. Respect requests to skip review or use another reviewer. Skip routine edits and explanations unless review is requested.

1. For a new review, pass the absolute Git worktree path as `directory`. Use the arguments below or the user's profile (`--profile <name>`), target, focus and constraints as `request`. When the user names no profile, leave it unset and pass their review goal and risk concerns so the OpenCode Liaison can choose from the configured descriptions. For an independent check of your uncommitted changes, use `--scope local` with repeated `--path` filters for the files you changed. For `--recheck` of the last Directive, pass its OpenCode `session` and the request instead.
2. While the review is running or if the tool loses contact and gives a continuation, call it again with **exactly** the returned arguments. Keep `after` when present: dropping it can return the previous Directive. Repeating `request` sends another command. Keep the reviewed files unchanged so the snapshot stays current.
3. If OpenCode asks a question, ask the user and send their answer as `request` with the same `session`. If the tool cannot confirm the follow-up was received, stop and report that uncertainty. Report other failures to the user.
4. Relay the Directive verbatim, starting with its verdict and status lines. Never present a partial or stale Directive as clean.

Review arguments: $ARGUMENTS
