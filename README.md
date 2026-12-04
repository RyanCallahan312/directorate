# Directorate

The Directorate is an evidence-gated code review plugin for OpenCode. See the [`@rc312/opencode-directorate` package](packages/opencode-directorate/README.md) for installation and usage.

See the [changelog](packages/opencode-directorate/CHANGELOG.md) for release notes.

## Workspace development

Install Git and run `mise install` to install the pinned Bun and Node.js versions. The same commands run on macOS, Linux, and Windows.

```sh
bun install --frozen-lockfile
bun run check       # lint, format check, build, typecheck, and test the workspaces
bun run build       # build the workspaces
bun run dev         # start workspace development processes
bun run format      # apply formatting and safe lint fixes
```

## Dogfood in OpenCode

After `bun run build`, launch `opencode` from the workspace root. The project config loads the local plugin, which registers its bundled agents and skill. Try: “Use The Directorate to review my local changes in default mode with one model.” Use `/directorate-configure` to change settings for this project.

Add workspace packages under `packages/`. TypeScript packages can extend `tsconfig.base.json`.

Use `bun run typecheck` for Effect diagnostics. The root Oxlint config enables the Effect-specific rules, and the [`effect-ts` agent skill](.agents/skills/effect-ts/SKILL.md) documents the installed API and conventions. Shared dependency versions live in the root `package.json` under `catalog`. Use `"catalog:"` in each manifest that needs one, then run `bun install` after changing a catalog version.

## Publish to npm

For changes that should appear in the next release, run `bun run changeset` and commit the Markdown file it creates. When preparing a release, run `bun run changeset version` from the workspace root to bump the package version and update the changelog. Match the plugin's workspace version in `bun.lock` to its new version in `package.json` and review the changes before packing.

Bun replaces catalog references with exact versions when it packs the plugin. The plugin's `prepack` script builds the Desktop bundle automatically.

```sh
bun install --frozen-lockfile
bun pm --cwd packages/opencode-directorate pack --destination "$PWD"
```

Install the resulting `.tgz` in a scratch environment and verify it loads in OpenCode. With an npm account authorized to publish the package, publish that same artifact:

```sh
npm publish ./rc312-opencode-directorate-0.2.2.tgz --access public
```

Use the tarball name that matches the version you packed.
