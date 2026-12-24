import { afterEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  verifyDocContracts,
  verifyDocumentedScripts,
  verifyMarkdownLinks,
  verifyReleaseDocs,
  verifySkillPolicyConsistency,
  verifySlashCommands,
} from "./doc-contract.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const scratchDirs: string[] = [];

const installedVersionDoc =
  ".agents/skills/effect-ts/references/installed-version.md";

const makeRepo = (files: ReadonlyMap<string, string>) => {
  const dir = mkdtempSync(path.join(tmpdir(), "directorate-doc-contract-"));
  scratchDirs.push(dir);

  for (const [relPath, content] of files) {
    const full = path.join(dir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  return dir;
};

const baseFixtureFiles = () =>
  new Map<string, string>([
    [
      "package.json",
      JSON.stringify({
        catalog: { effect: "4.2.2", tsrs: "7.1.0" },
        devDependencies: { "@effect/tsgo": "0.79.0" },
        scripts: {
          build: "turbo run build",
          check: "turbo run test",
          "prepare:release": "bun tools/prepare-release.ts",
        },
        workspaces: ["packages/*"],
      }),
    ],
    [
      "turbo.json",
      JSON.stringify({
        tasks: {
          build: {},
          test: {},
        },
      }),
    ],
    [
      "packages/opencode-directorate/package.json",
      JSON.stringify({
        imports: { "#*": "./src/*" },
        name: "@rc312/opencode-directorate",
        scripts: {
          build: "vite build",
          test: "bun test",
        },
      }),
    ],
    [
      "tsconfig.base.json",
      JSON.stringify({
        compilerOptions: {
          plugins: [
            {
              ignoreEffectSuggestionsInTscExitCode: false,
              name: "@effect/language-service",
            },
          ],
        },
      }),
    ],
    [
      "packages/opencode-directorate/test/stored/surface.json",
      JSON.stringify({
        commands: [
          { name: "directorate-export" },
          { name: "directorate-review" },
        ],
      }),
    ],
    [
      "packages/opencode-directorate/src/tui.ts",
      'const cmd = { slash: { name: "directorate-configure" } };\n',
    ],
    [
      "packages/opencode-directorate/src/gui.ts",
      'const cmd = { slash: { name: "directorate-configure" } };\n',
    ],
    [
      "README.md",
      [
        "# Directorate",
        "",
        "Run `bun run build` and `bun run check`.",
        "See [AGENTS](AGENTS.md#fast-iteration) and `/directorate-review`.",
        "```sh",
        "bun run prepare:release",
        'bun run prepare:release --publish "$RECEIPT"',
        "```",
      ].join("\n"),
    ],
    ["AGENTS.md", "# Agents\n\n## Fast iteration\n\nUse `bun run check`.\n"],
    [
      "packages/opencode-directorate/README.md",
      [
        "# Package",
        "",
        "Commands: `/directorate-review`, `/directorate-configure`, `/directorate-export`.",
        "Run `bun run build`.",
      ].join("\n"),
    ],
    [
      "packages/opencode-directorate/THEME.md",
      "- **Slash commands:** `/directorate-review`, `/directorate-configure`, `/directorate-export`.\n",
    ],
    [
      "packages/opencode-directorate/src/AGENTS.md",
      "- **Source imports**: use package-private `#` paths for imports.\n",
    ],
    [
      ".agents/skills/effect-ts/SKILL.md",
      [
        "This skill targets Effect `4.2.x` (catalog pins `effect@4.2.2`).",
        "Follow `package.json` `imports` for `#` imports.",
        "Suggestions fail `tsrs` when `ignoreEffectSuggestionsInTscExitCode: false` is set.",
      ].join("\n"),
    ],
    [
      installedVersionDoc,
      "- Toolchain: `tsrs@7.1.0` with `tsrs-lint` and `@effect/tsgo@0.79.0`; run the installed `tsrs`.\n",
    ],
  ]);

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("doc-contract gate", () => {
  test("verifies the live repository with zero violations", () => {
    const issues = verifyDocContracts(repoRoot);
    assert.deepEqual(issues, [], issues.join("\n"));
  });

  test("rejects retired or missing slash commands", () => {
    const clean = makeRepo(baseFixtureFiles());
    assert.deepEqual(verifySlashCommands(clean), []);

    const retiredFiles = baseFixtureFiles();
    retiredFiles.set(
      "packages/opencode-directorate/THEME.md",
      "- **Slash commands:** `/directorate-review`, `/directorate-ship`, `/directorate-configure`, `/directorate-export`.\n"
    );

    const retiredIssues = verifySlashCommands(makeRepo(retiredFiles));
    assert.match(
      retiredIssues.join("\n"),
      /THEME\.md:1 advertises unknown or retired slash command "\/directorate-ship"/u
    );

    const missingFiles = baseFixtureFiles();
    missingFiles.set(
      "packages/opencode-directorate/README.md",
      "Commands: `/directorate-review` and `/directorate-configure`.\n"
    );

    const missingIssues = verifySlashCommands(makeRepo(missingFiles));
    assert.match(
      missingIssues.join("\n"),
      /README\.md is missing active slash command "\/directorate-export"/u
    );
  });

  test("rejects dead documented bun run scripts and unimplemented Turbo tasks", () => {
    const clean = makeRepo(baseFixtureFiles());
    assert.deepEqual(verifyDocumentedScripts(clean), []);

    const deadDocFiles = baseFixtureFiles();
    deadDocFiles.set("README.md", "Run `bun run ghost-script`.\n");

    const deadDocIssues = verifyDocumentedScripts(makeRepo(deadDocFiles));
    assert.match(
      deadDocIssues.join("\n"),
      /README\.md:1 documents unknown script "bun run ghost-script"/u
    );

    const deadTurboFiles = baseFixtureFiles();
    deadTurboFiles.set(
      "package.json",
      JSON.stringify({
        scripts: {
          build: "turbo run build",
          dev: "turbo run dev",
        },
        workspaces: ["packages/*"],
      })
    );
    deadTurboFiles.set(
      "turbo.json",
      JSON.stringify({
        tasks: {
          build: {},
          dev: {},
        },
      })
    );

    const deadTurboIssues = verifyDocumentedScripts(makeRepo(deadTurboFiles));
    assert.match(
      deadTurboIssues.join("\n"),
      /root script "dev" forwards Turbo task "dev", which no workspace implements/u
    );
    assert.match(
      deadTurboIssues.join("\n"),
      /turbo\.json defines task "dev", which no workspace implements/u
    );
  });

  test("rejects broken relative links and missing heading anchors", () => {
    const clean = makeRepo(baseFixtureFiles());
    assert.deepEqual(verifyMarkdownLinks(clean), []);

    const brokenLinkFiles = baseFixtureFiles();
    brokenLinkFiles.set(
      "README.md",
      [
        "See [missing](./does-not-exist.md).",
        "See [bad anchor](AGENTS.md#no-such-heading).",
        "Ignore `[inline](./ignored.md)` and [ext](https://example.com).",
      ].join("\n")
    );

    const issues = verifyMarkdownLinks(makeRepo(brokenLinkFiles));
    assert.equal(issues.length, 2, issues.join("\n"));
    assert.match(
      issues.join("\n"),
      /README\.md:1 broken relative link "\.\/does-not-exist\.md"/u
    );
    assert.match(
      issues.join("\n"),
      /README\.md:2 broken heading anchor "AGENTS\.md#no-such-heading"/u
    );
  });

  test("requires the release receipt path and rejects publishing around it", () => {
    assert.deepEqual(verifyReleaseDocs(makeRepo(baseFixtureFiles())), []);
    const files = baseFixtureFiles();
    files.set(
      "README.md",
      [
        "```sh",
        "bun run prepare:release",
        "npm publish candidate.tgz",
        "```",
      ].join("\n")
    );
    assert.deepEqual(verifyReleaseDocs(makeRepo(files)), [
      "README.md must document publication from the verified release receipt",
      "README.md must route publication through the verified release receipt",
    ]);
  });

  test("rejects skill policy contradictions on # imports, LS exit codes, and catalog version", () => {
    const clean = makeRepo(baseFixtureFiles());
    assert.deepEqual(verifySkillPolicyConsistency(clean), []);

    const hashConflictFiles = baseFixtureFiles();
    hashConflictFiles.set(
      ".agents/skills/effect-ts/SKILL.md",
      [
        "This skill targets `effect@4.1.2`.",
        "Do not introduce `#` aliases or incidental barrels.",
        "Read `tsrs --noEmit` output (suggestions exit `0`).",
      ].join("\n")
    );

    const issues = verifySkillPolicyConsistency(makeRepo(hashConflictFiles));
    assert.match(issues.join("\n"), /unconditionally forbids `#` aliases/u);
    assert.match(
      issues.join("\n"),
      /claims Effect LS suggestions exit 0 unconditionally/u
    );
    assert.match(
      issues.join("\n"),
      /targets effect@4\.1\.2, contradicting root package\.json catalog effect@4\.2\.2/u
    );
  });

  test("rejects a stale compiler and missing lint provider", () => {
    const files = baseFixtureFiles();
    files.set(
      installedVersionDoc,
      "- Toolchain: `tsrs@7.0.0` with `@effect/tsgo@0.79.0`."
    );
    assert.deepEqual(verifySkillPolicyConsistency(makeRepo(files)), [
      `${installedVersionDoc} must document the catalog tsrs version on its Toolchain line`,
      `${installedVersionDoc} must name tsrs-lint on its Toolchain line`,
    ]);
  });

  test("rejects @effect/tsgo version drift in the installed-version Toolchain line", () => {
    const files = baseFixtureFiles();
    files.set(
      installedVersionDoc,
      "- Toolchain: `tsrs@7.1.0` with `tsrs-lint` and `@effect/tsgo@0.79.00`; run the installed `tsrs`.\n"
    );

    assert.deepEqual(verifySkillPolicyConsistency(makeRepo(files)), [
      `${installedVersionDoc} must document \`@effect/tsgo@0.79.0\` on its Toolchain line to match root package.json`,
    ]);
  });
});
