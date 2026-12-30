# @rc312/codex-directorate

## 0.1.2

### Patch Changes

- e35b793: Include third-party Effect license notices (`dist/THIRD-PARTY-NOTICES.md`) in the published MCP bundles and unwrap Windows npm `.cmd` OpenCode shims safely without a shell.

## 0.1.1

### Patch Changes

- de67269: Configure named review profiles with independent scopes, budgets, panel seats and lenses. Generated settings include iterate, standard and deep-audit. Agents use configurable descriptions to choose a profile when the request has a clear match. Select a profile explicitly with `--profile`. Each review seals its complete profile for later use, including re-checks.
- de67269: Guide agents to use The Directorate for code reviews, merge readiness checks and re-checks after fixes, even when the user does not name the plugin. Agents can also consider an independent review of risky changes before handoff.

## 0.1.0

### Minor Changes

- 9dc950d: Add `@rc312/codex-directorate`, an MCP server that lets the Codex CLI, the Codex IDE extension, and Codex in the ChatGPT desktop app run a Directorate review. Its `directorate_review` tool sends `/directorate-review` to OpenCode through the `opencode api` command and returns the Directive. A review that outlasts one tool call names its OpenCode session, and a later call with that session keeps waiting, answers a question, or runs `--recheck`. The repository is also a Codex plugin marketplace: `codex plugin marketplace add RyanCallahan312/directorate`, then `codex plugin add directorate@directorate`.

### Patch Changes

- 2878271: Review staged, unstaged, or committed changes independently. Narrow any comparison with literal paths and exclusions, save named scopes, review whole files at a revision, or start a fresh comparison since a previous seal.
