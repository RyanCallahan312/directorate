---
name: directorate-review
description: Use The Directorate for code review requests, checking a diff or PR for regressions, assessing merge readiness, or rechecking fixes. Consider it for an independent review of risky changes before handoff.
---

Use `directorate_review` when review would help, even if the user didn't name The Directorate. Respect requests to skip review or use another reviewer. Skip routine edits and explanations unless review is requested.

1. For a new review, pass the absolute Git worktree path as `directory`. In `request`, preserve the user's profile (`--profile <name>`), target, focus and constraints. When the user names no profile, leave it unset and pass their review goal and risk concerns so the OpenCode Liaison can choose from the configured descriptions. For an independent check of your uncommitted changes, use `--scope local` with repeated `--path` filters for the files you changed. For `--recheck` of the last Directive, pass its OpenCode `session` and the request instead.
2. Keep reviewed files unchanged while waiting. If the tool returns continuation arguments, call it again with those arguments **exactly**, including `after` when present: dropping `after` can return the previous Directive, and repeating `request` sends another command.
3. If OpenCode asks a question, get the user's answer and send it as `request` with the same `session`. If the tool cannot confirm the follow-up was received, stop and report that uncertainty instead of resending. Report other failures to the user.
4. Relay the Directive verbatim, starting with its verdict and status lines. Never present a partial or stale Directive as clean.
