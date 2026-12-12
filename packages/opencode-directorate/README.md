# The Directorate

An evidence-gated code review plugin for [OpenCode](https://opencode.ai).

Instead of trusting a single model's unverified pass, The Directorate enforces coverage, independent verification, and targeted re-checks before findings reach you:

- **Pinned snapshot & full coverage:** seals the diff or target files at start so agents review a fixed snapshot, requires every region in scope to be read (or explicitly skimmed/skipped), and flags mid-review edits as stale.
- **Independent verification:** candidate findings only reach the final report (**Directive**) after a different session verifies them against the sealed code.
- **Multi-model panels (Directorate Seats):** optionally runs several models in blind isolation, deduplicates overlapping findings, and routes everything through the same verification path.
- **Targeted re-checks (`--recheck`):** after fixes, re-seals the same target, carries forward read receipts for unchanged regions and prior findings, verifies whether each finding is resolved, and checks changed code for regressions.
- **Built-in guardrails:** automatically withholds secret-like files (`.env`, keys, credentials), keeps review agents read-only without shell access, and enforces a time budget on every review.

## Install

Requires OpenCode 2.5.1 (matching `@opencode/plugin` `2.5.1`).

```sh
opencode plugin add @rc312/opencode-directorate
```

This installs the plugin and adds it to your global OpenCode config. Next, set `experimental.subagent_depth` to at least `2` in that config file (default `~/.config/opencode/opencode.json` or `opencode.jsonc`) so the lead reviewer can dispatch investigators and verifiers (`3` is a recommended cap so nested subagents don't spin out of control):

```json
{
  "experimental": { "subagent_depth": 3 }
}
```

Load the plugin's commands, agents, and review lenses in a fresh OpenCode process, then run `/directorate-review` in any Git repository. It uses your existing OpenCode model out of the box—no extra API keys or config required. Use a fresh process when upgrading between Directorate versions.

> **One OpenCode server at a time:** Only one OpenCode server runs The Directorate actively; in additional servers, the plugin stands by (commands point to the active server) until that server exits.

## Usage

### `/directorate-review` — Run a review

Run `/directorate-review` from your normal OpenCode session. With no arguments, it uses your configured scope (`branch` by default) and prompts for panel choice and review mode: `iterate` (fast inner loop: defects in the touched risk surfaces), `standard` (defects, test gaps, and design notes), or `deep-audit` (adds broader ops, docs, and UX polish).

`iterate` includes test gaps only for the bug the change fixes. Quality items appear as non-blocking Advisory Notes.

Settings and retained reviews from earlier versions migrate to these modes automatically (`default` and `code-quality` become `standard`, `full` becomes `deep-audit`).

Pass plain-language instructions or start with a scope flag—`--scope branch` (commits ahead of the default branch plus uncommitted changes), `--scope local` (uncommitted changes only), or `--scope repository` (including unchanged files):

```text
/directorate-review PR #123, focus on migration safety, use one model
/directorate-review --scope local in standard mode
/directorate-review scope to everything in packages/
```

After fixing findings, re-check the review:

```text
/directorate-review --recheck
```

Pass a specific seal ID (`--recheck <seal-id>`, shown at the top of a Directive) to target an earlier review, optionally followed by a focus note. Re-checks reuse the earlier target and mode on a single model (without a panel) and revisit changed code, unreviewed regions, and affected findings.

### `/directorate-configure` — Configure defaults

Run `/directorate-configure` in the TUI or OpenCode Desktop (or pick **Configure The Directorate** from the command palette) to edit defaults interactively without starting an agent turn (you can also ask an agent in chat to inspect or update settings via `directorate_configure`):

- **Scope & mode:** default scope (`branch`, `local`, `repository`) and mode (`iterate`, `standard`, `deep-audit`)
- **Panel (Directorate Seats):** multi-model panel on/off, seat models, and thinking levels
- **Guardrails:** time budgets (10 minutes for `iterate`, 20 for `standard`, 60 for `deep-audit`) and disabled review lenses

Settings are stored in your OpenCode config directory (default `~/.config/opencode/directorate.jsonc`) and `<repo>/.opencode/directorate.jsonc` (project overrides, key by key). New files use JSONC: line and block comments and trailing commas are supported. Updating settings preserves comments; saving an empty scope removes its file. An existing `directorate.json` is read and updated in place. Keep only one filename per scope, or set `DIRECTORATE_SETTINGS` to an explicit global file. See [`directorate.example.json`](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/directorate.example.json) for an example.

### `/directorate-export` — Export a review

Run `/directorate-export` (optionally with a seal ID or filter like `everything in this project in the last month`) to write a local ZIP archive per matching review—Directive, snapshots, and available session transcripts—to the state directory's `exports/` folder (default `~/.local/state/opencode-directorate/exports/`).

Retained reviews expire after 31 days; exported ZIPs are kept separately. **Exports are unredacted** (they include raw code snapshots, prompts, and transcripts)—inspect before sharing.

### From Codex or Claude Code

The [Claude Code plugin](https://github.com/RyanCallahan312/directorate/tree/main/plugins/claude-directorate) and [Codex integration](https://github.com/RyanCallahan312/directorate/tree/main/packages/codex-directorate) each provide a `directorate_review` MCP tool. It sends `/directorate-review` to this OpenCode install and returns the Directive.

## How a review works

```mermaid
stateDiagram-v2
    direction TB
    state "Gate Check" as Gates
    state "Directive Filed" as Directive

    [*] --> Sealed: start review (snapshot & map)
    Sealed --> Reviewing: read regions & dispatch

    state Reviewing {
        direction LR
        [*] --> Investigate
        Investigate --> Verify: candidate findings
        Verify --> Investigate: follow-up leads
    }

    Reviewing --> Gates: ready to report
    Gates --> Reviewing: coverage, panel, drift, or verification gaps
    Gates --> Directive: gates pass, partial/stale filing, or lockdown
    Directive --> Sealed: fix & --recheck
    Directive --> [*]
```

Four bundled agents split the work:

- **Liaison** (`directorate_liaison`): lead reviewer that seals the target, reads every region in scope, coordinates investigators, panel seats, and verifiers, and files the Directive.
- **Auditor** (`directorate_auditor`): investigates one narrow question through a specific review lens and files candidate findings.
- **Directorate Seat** (`directorate_seat`): in a panel review, reviews the whole change independently on its own model without seeing other seats' findings.
- **Compliance** (`directorate_compliance`): confirms, refutes, deduplicates, or resolves candidate findings in a separate session before they enter the Directive (the Liaison may decide minor Auditor/Seat findings not previously verified).

## Contributing

Requires Git, Node.js, and Bun. From the repository root (run `mise install` for pinned versions):

```sh
bun install --frozen-lockfile
bun run check   # lint, format check, build, typecheck, and fast tests
bun run ci      # full local verification gate before merge
```

To test a local checkout in OpenCode, run `bun run build`, add `<repo>/packages/opencode-directorate` to `plugins` in `~/.config/opencode/opencode.jsonc` (or a local `opencode.jsonc`), and ensure `experimental.subagent_depth` is at least `2` (`3` recommended). `/reload` requests an OpenCode reload; local source edits are not guaranteed to load in a running process. Rebuild after TUI or Desktop settings UI edits and use a fresh OpenCode process to verify the result.

- [ARCHITECTURE.md](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/ARCHITECTURE.md) — vertical slices, live machines, and module boundaries
- [THEME.md](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/THEME.md) — Directorate naming and voice guide
