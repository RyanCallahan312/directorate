# Directorate

The Directorate is an evidence-gated code review plugin for [OpenCode](https://opencode.ai). **OpenCode is the only fully supported client.** The [Antigravity](packages/antigravity-directorate/README.md), [Claude Code](plugins/claude-directorate/README.md), and [Codex](packages/codex-directorate/README.md) plugins are **previews**—thin MCP wrappers (sharing [`packages/directorate-mcp`](packages/directorate-mcp)) that forward `/directorate-review` to a local OpenCode instance with The Directorate already set up.

See the [changelog](packages/opencode-directorate/CHANGELOG.md) for release notes.

## When agents use The Directorate

Try “Check this diff for regressions” or “Is this PR safe to merge?” Agents can select The Directorate without a slash command or a mention by name. The guidance also asks them to consider an independent review before handing off risky changes, such as a database migration or a permissions change. It leaves routine edits and explanations alone and respects requests to skip review.

The agent decides when to start a review. In OpenCode, you can turn off this automatic guidance globally or per project with **Auto** in `/directorate-configure` or `"auto": false` in `directorate.jsonc`. To request a review explicitly, use the commands below or ask for a Directorate review. After fixing reported findings, ask the agent to re-check them in the same session.

## Install

### OpenCode (supported)

Requires OpenCode 2.7.0 (matching `@opencode/plugin` `2.7.0`).

```sh
opencode plugin add @rc312/opencode-directorate
```

Set `experimental.subagent_depth` to at least `2` (`3` recommended) in your OpenCode config (`~/.config/opencode/opencode.json` or `opencode.jsonc`):

```json
{
  "experimental": { "subagent_depth": 3 }
}
```

Start a fresh OpenCode process and run `/directorate-review` in any Git repository. See [`@rc312/opencode-directorate`](packages/opencode-directorate/README.md) for full usage and configuration.

### Antigravity, Claude Code & Codex (preview)

These integrations are previews—thin wrappers that call your local OpenCode instance rather than running reviews independently. Before installing any of them, set up `@rc312/opencode-directorate` in OpenCode above, confirm `/directorate-review` works with OpenCode's background service enabled (the default), and make sure Node.js 22+, `npx`, and `opencode` are on your `PATH`.

#### Antigravity (preview)

Install the Antigravity plugin with the Antigravity CLI (it syncs with the Antigravity App):

```sh
agy plugin install https://github.com/RyanCallahan312/directorate/tree/main/plugins/antigravity-directorate
```

Run `/directorate-review` or ask Antigravity to run a Directorate review. See [`packages/antigravity-directorate`](packages/antigravity-directorate/README.md) for manual `~/.gemini/config/mcp_config.json` setup and configuration options.

#### Claude Code (preview)

In Claude Code:

```text
/plugin marketplace add RyanCallahan312/directorate
/plugin install directorate@directorate
/reload-plugins
```

Run `/directorate:review` to start a review. See [`plugins/claude-directorate`](plugins/claude-directorate/README.md) for details.

#### Codex (preview)

Install the Codex plugin:

```sh
codex plugin marketplace add RyanCallahan312/directorate
codex plugin add directorate@directorate
```

Then ask Codex to run a Directorate review. See [`packages/codex-directorate`](packages/codex-directorate/README.md) for ChatGPT desktop app steps, manual `~/.codex/config.toml` MCP setup, and configuration options.

## Workspace development

Install Git and run `mise install` to install the pinned Bun and Node.js versions. The same commands run on macOS, Linux, and Windows.

```sh
bun install --frozen-lockfile
bun run check       # lint, format check, build, typecheck, fast tests, tools tests, and control checks
bun run build       # build the Desktop and TUI plugin bundles and the MCP servers
bun run typecheck   # TypeScript and Effect language-service diagnostics
bun run format      # apply formatting and safe lint fixes
bun run ci          # full local verification gate before merge
```

See [`AGENTS.md`](AGENTS.md) and [`packages/opencode-directorate/test/README.md`](packages/opencode-directorate/test/README.md) for the fast inner-loop test commands (`test:file`, `test:changed`, `controls --changed`) and test suites. See [`packages/opencode-directorate/ARCHITECTURE.md`](packages/opencode-directorate/ARCHITECTURE.md) and [`packages/opencode-directorate/src/AGENTS.md`](packages/opencode-directorate/src/AGENTS.md) for slice boundaries, live machines, and modeling rules.

## Dogfood in OpenCode

Run `bun run build`, then add `<repo>/packages/opencode-directorate` to `plugins` and set `experimental.subagent_depth` to at least `2` (`3` recommended) in `~/.config/opencode/opencode.jsonc` (or a local `opencode.jsonc`). Launch `opencode` from any Git repository (or run `/reload` after edits; re-run `bun run build` first after TUI or Desktop settings UI edits, and restart OpenCode when switching plugin versions).

Try `/directorate-review --profile standard --scope local` or “Use The Directorate to review my local changes with one model.” Use `/directorate-configure` to change global or project settings (this repository's project overrides live in `.opencode/directorate.jsonc`).

## Dogfood in Antigravity

Run `bun run build`, then register `<repo>/packages/antigravity-directorate/dist/antigravity-directorate.js` as an MCP server in `~/.gemini/config/mcp_config.json` (or `.agents/mcp_config.json`), as the [package's development notes](packages/antigravity-directorate/README.md#development) show. Ask Antigravity to “run a Directorate review of my local changes”; the review appears in OpenCode as a session titled **Directorate review (Antigravity)**.

The Antigravity plugin ([`plugins/antigravity-directorate`](plugins/antigravity-directorate/mcp_config.json)) starts the published npm package, not the local build.

## Dogfood in Codex

Run `bun run build`, then register `<repo>/packages/codex-directorate/dist/codex-directorate.js` as an MCP server in `~/.codex/config.toml`, as the [package's development notes](packages/codex-directorate/README.md#development) show. Ask Codex to “run a Directorate review of my local changes”; the review appears in OpenCode as a session titled **Directorate review (Codex)**.

This repository is also a Codex plugin marketplace ([`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json)). Its `directorate` plugin ([`plugins/directorate`](plugins/directorate/.mcp.json)) starts the published npm package, not the local build.

## Dogfood in Claude Code

From the repository root, launch Claude Code with the local plugin and server:

```sh
bun run --cwd plugins/claude-directorate build
chmod +x plugins/claude-directorate/dist/claude-directorate.js
DIRECTORATE_MCP_PACKAGE="$PWD/plugins/claude-directorate" claude --plugin-dir "$PWD/plugins/claude-directorate"
```

Run `/directorate:review --scope local`. To use the [marketplace plugin](plugins/claude-directorate/README.md) with the published server instead, follow the [Claude Code install steps](#claude-code-preview).

## Workspace conventions

Add workspace packages under `packages/` or `plugins/`. The Antigravity, Claude Code, and Codex workspaces each own their entry point, session title, and npm bundle. Put shared review behavior in the private `packages/directorate-mcp` workspace. `bun run boundaries` checks Turbo's dependency rules and scans client files for cross-references, including MCP launch commands and documentation. TypeScript packages can extend `tsconfig.base.json`.

Use `bun run typecheck` for TypeScript and Effect language-service diagnostics (`effect-tsgo`; suggestions also fail exit code). The root Oxlint config enables Ultracite, Effect, `@xstate/effect`, and Directorate modeling and module-boundary rules (`tools/oxlint/directorate/`), and the [`effect-ts` agent skill](.agents/skills/effect-ts/SKILL.md) documents the installed Effect 4 API and conventions. Shared dependency versions live in the root `package.json` under `catalog`. Use `"catalog:"` in each manifest that needs one, then run `bun install` after changing a catalog version.

## Publish to npm

Run `bun run changeset` for user-facing changes and commit the file it creates. To cut a release, run `bun run changeset version`, update `bun.lock` for the new workspace version, and commit the reviewed version and changelog changes.

From that clean commit, qualify the release on macOS or glibc Linux (arm64 or x64) with the pinned Bun and Node.js versions, Git, Python 3, and npm registry access:

```sh
bun run prepare:release
```

The command runs full local CI, packs once via `prepack`, and installs the archive with Bun in a fresh consumer outside the checkout. It checks the installed package and dependency origins, a real filesystem operation, and the supported entrypoints and migration. It also installs the pinned OpenCode host from npm and drives the TUI against a private server through discovery, settings save, RPC readback, and exit. Normal `bun run check` and `bun run ci` do not run this live release smoke.

The command prints an absolute tarball path and a receipt path under `.cache/`. The receipt binds the source commit, package and dependency versions, OpenCode version, stage outcomes, and tarball SHA-256. With a publishing-authorized npm account, explicitly publish from that receipt (`RECEIPT` is the printed receipt path):

```sh
bun run prepare:release --publish "$RECEIPT"
```

Publication rechecks the clean commit, required stages, and archive digest before passing the same tarball to npm. The receipt covers `@rc312/opencode-directorate` only: the `@rc312/antigravity-directorate`, `@rc312/codex-directorate`, and `@rc312/claude-directorate` bundles share the changesets and full local CI and are published separately. For a local scratch install, use `bun add /absolute/path/to/the-verified.tgz`. The [OpenCode installation instructions](packages/opencode-directorate/README.md#install) are for the published npm package.
