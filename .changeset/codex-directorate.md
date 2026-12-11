---
"@rc312/codex-directorate": minor
---

Add `@rc312/codex-directorate`, an MCP server that lets the Codex CLI, the Codex IDE extension, and Codex in the ChatGPT desktop app run a Directorate review. Its `directorate_review` tool sends `/directorate-review` to OpenCode through the `opencode api` command and returns the Directive. A review that outlasts one tool call names its OpenCode session, and a later call with that session keeps waiting, answers a question, or runs `--recheck`. The repository is also a Codex plugin marketplace: `codex plugin marketplace add RyanCallahan312/directorate`, then `codex plugin add directorate@directorate`.
