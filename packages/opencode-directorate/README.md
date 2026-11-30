# The Directorate

An evidence-gated code review plugin for [OpenCode](https://opencode.ai).

Instead of trusting a single model's unverified pass, The Directorate enforces coverage, independent verification, and clean fix loops before findings reach you:

- **Pinned snapshot & full coverage:** seals the diff or target files at start so agents review a fixed snapshot, requires every region in scope to be read (or explicitly skipped), and flags mid-review edits as stale.
- **Independent verification:** candidate findings only reach the final report (**Directive**) after a different session verifies them against the sealed code.
- **Multi-model panels (Directorate Seats):** optionally runs several models in blind isolation, deduplicates overlapping findings, and routes everything through the same verification path.
- **Automated fix loops (`/directorate-ship`):** reviews, fixes verified findings, and re-checks the diff until a clean Directive comes back—without committing, pushing, approving, or merging.
- **Built-in guardrails:** automatically withholds secret-like files (`.env`, keys, credentials) and enforces a time budget on every review.

## Install

Requires OpenCode 2.4.2 (matching `@opencode/plugin` `2.4.2`).

Install the package globally and print its path:

```sh
npm install --global @rc312/opencode-directorate
echo "$(npm root --global)/@rc312/opencode-directorate"
```

Add that absolute path to `~/.config/opencode/opencode.jsonc` and set `experimental.subagent_depth` to at least `2` so the lead reviewer can dispatch investigators and verifiers (`3` is a recommended cap so nested subagents don't spin out of control):

```json
{
  "plugins": ["/absolute/path/to/node_modules/@rc312/opencode-directorate"],
  "experimental": { "subagent_depth": 3 }
}
```

Restart OpenCode (or run `/reload`) to load the plugin's commands, agents, and review lenses, then run `/directorate-review` in any Git repository. It uses your existing OpenCode model out of the box—no extra API keys or config required.

> **One OpenCode server at a time:** Only one OpenCode server runs The Directorate actively; in additional servers, the plugin stands by (commands point to the active server) until that server exits. Upgrading from `0.1.x`? Stop older servers first (see [CHANGELOG.md](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/CHANGELOG.md)).

## Usage

### `/directorate-review` — Run a review

Run `/directorate-review` from your normal OpenCode session. With no arguments, it uses your configured scope (`branch` by default) and prompts for panel choice and review mode: `default` (defects and test gaps), `code-quality` (adds maintainability and design), or `full` (adds broader ops, docs, and UX polish).

Pass plain-language instructions or start with a scope flag—`--scope branch` (commits ahead of the default branch plus uncommitted changes), `--scope local` (uncommitted changes only), or `--scope repository` (including unchanged files):

```text
/directorate-review PR #123, focus on migration safety, use one model
/directorate-review --scope local in code-quality mode
/directorate-review scope to everything in packages/
```

After fixing findings, re-check the review:

```text
/directorate-review --recheck
```

Pass a specific seal ID (`--recheck <seal-id>`, shown at the top of a Directive) to target an earlier review. Re-checks reuse the earlier target and mode on a single model (without a panel) and revisit changed code, unreviewed regions, and affected findings.

### `/directorate-ship` — Review, fix, and re-check automatically

Run `/directorate-ship` from the session that should edit your code:

```text
/directorate-ship --scope local focus on migration safety
```

The Directorate reviews the change, your agent fixes every verified finding, and the review re-checks until a clean Directive with full coverage comes back. Ship performs no Git or PR writes itself and instructs your agent not to commit, push, approve, or merge. Sending a normal prompt pauses the loop and hands control back to you.

| Command | Effect |
| --- | --- |
| `/directorate-ship status` | Show current progress, latest seal ID, and why it stopped. |
| `/directorate-ship pause` | Pause automatic continuations. |
| `/directorate-ship resume` | Reassess from the saved Directive and continue. |
| `/directorate-ship stop` | End the loop; existing edits and filed reviews remain. |

### `/directorate-configure` — Configure defaults

Run `/directorate-configure` in the TUI or OpenCode Desktop (or pick **Configure The Directorate** from the command palette) to edit defaults interactively without starting an agent turn:

- **Scope & mode:** default scope (`branch`, `local`, `repository`) and mode (`default`, `code-quality`, `full`)
- **Panel (Directorate Seats):** multi-model panel on/off, seat models, and thinking levels
- **Guardrails:** time budgets and disabled review lenses

Settings are stored in your OpenCode config directory (default `~/.config/opencode/directorate.json`) and `<repo>/.opencode/directorate.json` (project overrides, key by key). See [`directorate.example.json`](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/directorate.example.json) for an example.

### `/directorate-export` — Export a review

Run `/directorate-export` (optionally with a seal ID or filter like `everything in this project in the last month`) to write a local ZIP archive per matching review—Directive, snapshots, and available session transcripts—to the state directory's `exports/` folder (default `~/.local/state/opencode-directorate/exports/`).

Retained reviews expire after 31 days; exported ZIPs are kept separately. **Exports are unredacted** (they include raw code snapshots, prompts, and transcripts)—inspect before sharing.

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
    Gates --> Directive: gates pass, partial/stale filing, or budget expires
    Directive --> Sealed: fix & --recheck / ship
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
bun run check   # lint, format check, build, typecheck, and tests
```

To test a local checkout in OpenCode, launch `opencode` from the repository root (its `opencode.jsonc` already loads the plugin), or add `<repo>/packages/opencode-directorate` to `plugins` in `~/.config/opencode/opencode.jsonc` to test against other repositories. Run `/reload` after edits (re-run `bun run build` first after Desktop settings UI edits).

- [ARCHITECTURE.md](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/ARCHITECTURE.md) — vertical slices, state machines, and module boundaries
- [src/statecharts/README.md](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/src/statecharts/README.md) — full statechart atlas
- [THEME.md](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/THEME.md) — Directorate naming and voice guide
