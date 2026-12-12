# @rc312/codex-directorate

## 0.1.0

### Minor Changes

- 9dc950d: Add `@rc312/codex-directorate`, an MCP server that lets the Codex CLI, the Codex IDE extension, and Codex in the ChatGPT desktop app run a Directorate review. Its `directorate_review` tool sends `/directorate-review` to OpenCode through the `opencode api` command and returns the Directive. A review that outlasts one tool call names its OpenCode session, and a later call with that session keeps waiting, answers a question, or runs `--recheck`. The repository is also a Codex plugin marketplace: `codex plugin marketplace add RyanCallahan312/directorate`, then `codex plugin add directorate@directorate`.

### Patch Changes

- 2878271: Review staged, unstaged, or committed changes independently. Narrow any comparison with literal paths and exclusions, save named scopes, review whole files at a revision, or start a fresh comparison since a previous seal.
