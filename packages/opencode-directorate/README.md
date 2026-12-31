# The Directorate

An evidence-gated code review plugin for [OpenCode](https://opencode.ai).

Instead of trusting a single model's unverified pass, The Directorate enforces coverage, independent verification, and targeted re-checks before findings reach you:

- **Pinned snapshot & full coverage:** seals the diff or target files at start so agents review a fixed snapshot, requires every region in scope to be read (or explicitly skimmed/skipped), and flags mid-review edits as stale.
- **Independent verification:** candidate findings only reach the final report (**Directive**) after a different session verifies them against the sealed code.
- **Multi-model panels (Directorate Seats):** optionally runs several models in blind isolation, deduplicates overlapping findings, and routes everything through the same verification path.
- **Targeted re-checks (`--recheck`):** after fixes, re-seals the same target, carries forward read receipts for unchanged regions and prior findings, verifies whether each finding is resolved, and checks changed code for regressions.
- **Built-in guardrails:** automatically withholds secret-like files (`.env`, keys, credentials), keeps review agents read-only without shell access, and enforces a time budget on every review.

## Install

Requires OpenCode 2.7.0 (matching `@opencode/plugin` `2.7.0`).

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

> **Multiple OpenCode servers:** Servers can run independent reviews at the same time, including in the same repository. Keep each live review and its child sessions on the server that started it. A second server can list reviews, but writes and exports for a busy review must wait until its writer stops.
>
> On storage shared across hosts, claims from another host never expire automatically. If that host crashes, retry there to reclaim its abandoned claims, or verify the owner has stopped before removing a leftover claim manually.
>
> **Upgrading:** Stop servers running older versions before starting the new version. A detected legacy `server.lease` in the selected state directory puts the new server on standby until the old one exits. All servers sharing storage should run the same version.

## Usage

OpenCode agents can dispatch the Liaison for requests like “Check this diff for regressions” or “Is this PR safe to merge?” The Liaison's description also suggests an independent review before handing off risky changes. The agent decides when to use it. You can always request or skip a review explicitly, or disable automatic review guidance with `"auto": false` (or **Auto** in `/directorate-configure`).

### `/directorate-review` — Run a review

Run `/directorate-review --profile iterate --scope local` for a quick review of uncommitted edits. A bare `/directorate-review` offers a choice of profile and panel preference. When you give a target or request without naming a profile, the Liaison compares the goal, risk and scope with your profile descriptions. It chooses the most specific clear match, including custom profiles. If there’s no clear match, it uses the configured default (initially `standard`). An explicit profile always takes precedence.

Each seal records the profile name and its complete settings. Explicit scope, panel, model or time requests apply to that run and leave the profile unchanged. Editing or deleting a profile affects future reviews.

Choose a scope in plain language or with `--scope`. Each scope describes one comparison or a whole-file snapshot:

| Scope | What the review covers |
| --- | --- |
| `unstaged` | Tracked edits since staging (`git diff`). Add `--include-untracked` to include new, nonignored files. |
| `staged` | Changes ready to commit (`git diff --cached`). Later edits on disk are outside this comparison. |
| `local` | The net change from HEAD to the working tree, including nonignored new files. |
| `committed` | Commits on this branch since it diverged from the default branch. |
| `branch` | The net change from that divergence point to the working tree, including local changes. |
| `repository` | Whole files in the working tree, including unchanged files. |

Narrow any comparison or snapshot with `--path` and `--exclude`. Repeat either flag for multiple literal, repository-relative files or directories. Quote paths with spaces. Put flags before the free-form request. Exclusions win. Reviewers may still consult supporting context outside the selected change.

```text
/directorate-review --scope unstaged --path src/ --exclude src/generated/ check error handling
/directorate-review --scope staged
/directorate-review --scope committed --path "client app"
/directorate-review --path src/ review PR #123, focus on migration safety
/directorate-review compare v1.0 directly to v1.1, excluding docs/
/directorate-review review all files in src/ at v1.1, including unchanged ones
/directorate-review --since-last-review
```

A partially staged file has two different diffs. If HEAD contains `10`, the index contains `30`, and the file now contains `60`, `staged` reviews `10 → 30`, `unstaged` reviews `30 → 60`, and `local` reviews `10 → 60`. The seal preserves both sides even if you stage another edit.

### Preview scope and follow up on evidence

```text
/directorate-review --plan --scope local --path src --exclude src/generated
```

Ask for a plan to see the comparison, path filters, profile, budget and partitions before review. Concrete intent conflicts also pause the review. Confirm within 30 minutes. The Directorate checks the target again and starts the full review budget on confirmation. If the code moved or the plan expired, request a fresh plan. Partitions split the reading work; the Directive still accounts for every region in one inventory.

The Liaison can preview coverage, active assignments and missing evidence before filing. An undecided lead can say what Compliance checked, which fact is missing and what would settle it. A partial or stale Directive gives no clearance. On a re-check the earlier search is history, not proof: supply the missing fact with your request. The Directive distinguishes retained findings, new verification, fixes, refutations and new defects.

### Re-checks

`--since-last-review` starts a fresh review of changes from the last reported seal in this working tree to the current files. It inherits the earlier path boundaries. You can also ask for changes since a specific reported seal ID. To revisit findings and reuse prior reads instead, run a re-check:

```text
/directorate-review --recheck
```

Pass a specific seal ID (`--recheck <seal-id>`, shown at the top of a Directive) to target an earlier review, optionally followed by a focus note. A re-check uses the original target and sealed profile, even if the file has changed. It uses one model and the profile's re-check budget. Omit `--profile` when re-checking. Use `--plan --recheck <seal-id>` to confirm the new inventory first.

### `/directorate-configure` — Configure profiles

In the TUI or OpenCode Desktop, run `/directorate-configure`, choose global or project settings, and select **Save** to generate a file. New files include three editable profiles. Each starts with the `branch` scope, a single model and no disabled lenses. The budgets below are in minutes.

| Profile | Review policy | Single | Panel | Re-check |
| --- | --- | --: | --: | --: |
| `iterate` | Defects in touched areas and test gaps for the bug being fixed | 10 | 15 | 10 |
| `standard` | Defects, test gaps and design notes | 20 | 30 | 10 |
| `deep-audit` | Broader coverage including operations, documentation and UX | 60 | 90 | 30 |

Choose **Edit profile** to select one, then **New profile…** to copy it under a new name. Set its review policy, default scope, panel preferences, seat models and thinking levels, budgets and disabled lenses independently. **Default profile** sets the fallback for ambiguous requests. **Auto** (`auto`, default `true`) controls whether the Liaison's description encourages agents to dispatch The Directorate automatically for code reviews and risky changes or only when explicitly requested. To delete a custom profile, first choose a different default. **Clear this file** removes the selected file on save. Agents can inspect and save settings with `directorate_configure`.

Use **Profile description** to explain when agents should choose a profile. Give a specific review goal or kind of change in one line of up to 400 characters. Older profiles without a description inherit one from their review policy. The description helps the Liaison choose a profile before sealing. Re-checks keep the original selection.

Each entry in `profiles` must be complete. The policy controls review depth independently of the profile name. For example, this project file adds a `release` profile with a named `backend` scope. Run `/directorate-review --profile release --scope backend` or use the configured defaults.

```json
{
  "version": 1,
  "default_profile": "release",
  "auto": true,
  "profiles": {
    "release": {
      "description": "Backend release readiness, especially schema migrations and rollback plans.",
      "policy": "deep-audit",
      "default_scope": "backend",
      "scopes": {
        "backend": {
          "scope": "branch",
          "paths": ["src/platform", "src/records"],
          "exclude": ["src/platform/generated"]
        }
      },
      "budget_minutes": 45,
      "recheck_budget_minutes": 15,
      "panel": {
        "enabled": false,
        "models": [{ "model": "openai/gpt-6.2-sol", "variant": "high" }],
        "budget_minutes": 75
      },
      "lenses": { "disabled": [] }
    }
  }
}
```

Names start with a lowercase letter and contain up to 64 lowercase letters, digits, underscores or hyphens. Profile names reserve `constructor` and `unset`. Define a custom default profile in the same file and a named default scope inside its profile. Named scopes use a built-in scope and cannot replace one.

Global settings live in your OpenCode config directory (usually `~/.config/opencode/directorate.jsonc`). Set `DIRECTORATE_SETTINGS` to choose another global file. A project file at `<repo>/.opencode/directorate.jsonc` replaces entire profiles by name and can select its own default and `auto` setting. Other profiles remain available. JSONC supports comments and trailing commas. An existing `directorate.json` is updated in place. Keep one filename per location.

Flat settings from earlier versions become complete profiles after an update: the global file when OpenCode starts, and a project file when you open that project. Each file is rewritten in place with its comments, and your effective settings stay the same. A converted project file holds the profiles its settings affect and inherits the rest from your global file. If the project file is tracked by Git, commit the change once everyone on the project uses a version that reads it.

`version` is the settings schema version, currently `1`. Conversions and saves write it. Files without it still load. The Directorate asks you to update if a file uses a newer version. Keep flat settings and profiles in separate files during migration. See the [full example](https://github.com/RyanCallahan312/directorate/blob/main/packages/opencode-directorate/directorate.example.json).

### `/directorate-export` — Export a review

Run `/directorate-export` (optionally with a seal ID or filter like `everything in this project in the last month`) to write a local ZIP archive per matching review—Directive, snapshots, and available session transcripts—to the state directory's `exports/` folder (default `~/.local/state/opencode-directorate/exports/`).

Retained reviews expire after 31 days; exported ZIPs are kept separately. **Exports are unredacted** (they include raw code snapshots, prompts, and transcripts)—inspect before sharing.

### From Antigravity, Codex, or Claude Code

The [Antigravity integration](https://github.com/RyanCallahan312/directorate/tree/main/packages/antigravity-directorate), [Claude Code plugin](https://github.com/RyanCallahan312/directorate/tree/main/plugins/claude-directorate), and [Codex integration](https://github.com/RyanCallahan312/directorate/tree/main/packages/codex-directorate) each provide a `directorate_review` MCP tool. It sends `/directorate-review` to this OpenCode install and returns the Directive.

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
