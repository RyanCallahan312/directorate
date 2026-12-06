# Directorate

The Directorate is an evidence-gated code review plugin for OpenCode. See the [`@rc312/opencode-directorate` package](packages/opencode-directorate/README.md) for installation and usage.

See the [changelog](packages/opencode-directorate/CHANGELOG.md) for release notes.

## Workspace development

Install Git and run `mise install` to install the pinned Bun and Node.js versions. The same commands run on macOS, Linux, and Windows.

```sh
bun install --frozen-lockfile
bun run check       # lint, format check, build, typecheck, fast tests, tools tests, and control checks
bun run build       # build the Desktop and TUI plugin bundles
bun run typecheck   # TypeScript and Effect language-service diagnostics
bun run format      # apply formatting and safe lint fixes
bun run ci          # full local verification gate before merge
```

See [`AGENTS.md`](AGENTS.md) and [`packages/opencode-directorate/test/README.md`](packages/opencode-directorate/test/README.md) for the fast inner-loop test commands (`test:file`, `test:changed`, `controls --changed`) and test suites. See [`packages/opencode-directorate/ARCHITECTURE.md`](packages/opencode-directorate/ARCHITECTURE.md) and [`packages/opencode-directorate/src/AGENTS.md`](packages/opencode-directorate/src/AGENTS.md) for slice boundaries, live machines, and modeling rules.

## Dogfood in OpenCode

Run `bun run build`, then add `<repo>/packages/opencode-directorate` to `plugins` and set `experimental.subagent_depth` to at least `2` (`3` recommended) in `~/.config/opencode/opencode.jsonc` (or a local `opencode.jsonc`). Launch `opencode` from any Git repository (or run `/reload` after edits; re-run `bun run build` first after TUI or Desktop settings UI edits, and restart OpenCode when switching plugin versions).

Try `/directorate-review --scope local` or “Use The Directorate to review my local changes in default mode with one model.” Use `/directorate-configure` to change global or project settings (this repository's project overrides live in `.opencode/directorate.json`).

## Workspace conventions

Add workspace packages under `packages/`. TypeScript packages can extend `tsconfig.base.json`.

Use `bun run typecheck` for TypeScript and Effect language-service diagnostics (`effect-tsgo`; suggestions also fail exit code). The root Oxlint config enables Ultracite, Effect, `@xstate/effect`, and Directorate modeling and module-boundary rules (`tools/oxlint/directorate/`), and the [`effect-ts` agent skill](.agents/skills/effect-ts/SKILL.md) documents the installed Effect 4 API and conventions. Shared dependency versions live in the root `package.json` under `catalog`. Use `"catalog:"` in each manifest that needs one, then run `bun install` after changing a catalog version.

## Publish to npm

For changes that should appear in the next release, run `bun run changeset` and commit the Markdown file it creates. When preparing a release, run `bun run changeset version` from the workspace root to bump the package version and update the changelog. Match the plugin's workspace version in `bun.lock` to its new version in `package.json`, run `bun run ci`, and review the changes before packing.

Bun replaces catalog references with exact versions when it packs the plugin. The plugin's `prepack` script builds the Desktop and TUI bundles automatically.

```sh
bun install --frozen-lockfile
bun pm --cwd packages/opencode-directorate pack --destination "$PWD"
```

Install the resulting `.tgz` in a scratch environment and verify it loads in OpenCode. With an npm account authorized to publish the package, publish that same artifact:

```sh
npm publish ./rc312-opencode-directorate-0.2.2.tgz --access public
```

Use the tarball name that matches the version you packed.
