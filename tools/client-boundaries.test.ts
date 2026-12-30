import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import codexMarketplace from "../.agents/plugins/marketplace.json" with { type: "json" };
import claudeMarketplace from "../.claude-plugin/marketplace.json" with { type: "json" };
import antigravity from "../packages/antigravity-directorate/package.json" with { type: "json" };
import codex from "../packages/codex-directorate/package.json" with { type: "json" };
import { probeSync } from "../packages/opencode-directorate/test/process.ts";
import antigravityMcp from "../plugins/antigravity-directorate/mcp_config.json" with { type: "json" };
import antigravityPlugin from "../plugins/antigravity-directorate/plugin.json" with { type: "json" };
import claudePlugin from "../plugins/claude-directorate/.claude-plugin/plugin.json" with { type: "json" };
import claudeMcp from "../plugins/claude-directorate/.mcp.json" with { type: "json" };
import claude from "../plugins/claude-directorate/package.json" with { type: "json" };
import codexPlugin from "../plugins/directorate/.codex-plugin/plugin.json" with { type: "json" };
import codexMcp from "../plugins/directorate/.mcp.json" with { type: "json" };

const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SEMVER = /^\d+\.\d+\.\d+$/u;

test("the marketplaces and plugins launch their public MCP packages", () => {
  const claudeEntry = claudeMarketplace.plugins.find(
    (entry) => entry.name === claudePlugin.name
  );

  const codexEntry = codexMarketplace.plugins.find(
    (entry) => entry.name === codexPlugin.name
  );

  assert.equal(claudeEntry?.source, "./plugins/claude-directorate");
  assert.equal(codexEntry?.source.path, "./plugins/directorate");
  assert.equal(codexPlugin.mcpServers, "./.mcp.json");
  assert.equal(codexMcp.mcpServers.directorate.command, "npx");
  assert.deepEqual(codexMcp.mcpServers.directorate.args, [
    "-y",
    `${codex.name}@latest`,
  ]);
  assert.equal(claudeMcp.mcpServers.directorate.command, "npx");
  assert.deepEqual(claudeMcp.mcpServers.directorate.args, [
    "-y",
    `\${DIRECTORATE_MCP_PACKAGE:-${claude.name}@latest}`,
  ]);
  assert.equal(antigravityPlugin.name, "directorate");
  assert.match(antigravityPlugin.name, KEBAB_CASE);
  assert.match(antigravityPlugin.version, SEMVER);
  assert.ok(antigravityPlugin.displayName.trim().length > 0);
  assert.ok(antigravityPlugin.description.trim().length > 0);
  assert.ok(
    antigravityPlugin.suggestedPrompts.length > 0 &&
      antigravityPlugin.suggestedPrompts.length <= 3
  );
  assert.ok(
    existsSync(
      new URL(
        `../plugins/antigravity-directorate/${antigravityPlugin.logo}`,
        import.meta.url
      )
    )
  );
  assert.equal(antigravityMcp.mcpServers.directorate.command, "npx");
  assert.deepEqual(antigravityMcp.mcpServers.directorate.args, [
    "-y",
    `${antigravity.name}@latest`,
  ]);
  assert.ok(antigravityMcp.mcpServers.directorate.timeoutSeconds >= 300);
  assert.equal(
    antigravityMcp.mcpServers.directorate.tools.directorate_review.eager,
    true
  );
});

test("the Antigravity plugin skill names match their directories and advertised slash command", async () => {
  const skillsDir = path.join(
    import.meta.dirname,
    "../plugins/antigravity-directorate/skills"
  );

  const skillDirs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  assert.deepEqual(skillDirs, ["directorate-review"]);

  const readme = await Bun.file(
    new URL("../plugins/antigravity-directorate/README.md", import.meta.url)
  ).text();

  await Promise.all(
    skillDirs.map(async (dirName) => {
      assert.match(dirName, KEBAB_CASE);

      const skill = await Bun.file(
        path.join(skillsDir, dirName, "SKILL.md")
      ).text();

      const metadata = skill.split(/^---\s*$/mu)[1] ?? "";

      const declaredName = /^name:\s*(?<name>\S+)\s*$/mu.exec(metadata)
        ?.groups?.["name"];

      assert.equal(declaredName, dirName);
      assert.ok(
        readme.includes(`/${dirName}`),
        `plugins/antigravity-directorate/README.md must advertise /${dirName}`
      );
    })
  );
});

for (const file of [
  "../plugins/antigravity-directorate/skills/directorate-review/SKILL.md",
  `../plugins/directorate/${codexPlugin.skills}code-review/SKILL.md`,
  "../plugins/claude-directorate/skills/review/SKILL.md",
]) {
  test(`agents can select the review skill in ${file}`, async () => {
    const skill = await Bun.file(new URL(file, import.meta.url)).text();
    const metadata = skill.split(/^---\s*$/mu)[1] ?? "";
    assert.match(metadata, /^description: .*code review/imu);
    assert.doesNotMatch(metadata, /^disable-model-invocation:\s*true/imu);
    assert.match(skill, /directorate_review/u);
  });
}

const makeBoundaryFixture = () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "directorate-launcher-"));

  for (const folder of [
    "packages/antigravity-directorate",
    "plugins/antigravity-directorate",
    "packages/codex-directorate",
    "plugins/directorate",
    "plugins/claude-directorate",
  ]) {
    mkdirSync(path.join(cwd, folder), { recursive: true });
  }

  return cwd;
};

for (const [directory, configFile, sibling] of [
  ["plugins/antigravity-directorate", "mcp_config.json", claude.name],
  ["plugins/antigravity-directorate", "mcp_config.json", codex.name],
  ["plugins/directorate", ".mcp.json", claude.name],
  ["plugins/directorate", ".mcp.json", antigravity.name],
  ["plugins/claude-directorate", ".mcp.json", codex.name],
  ["plugins/claude-directorate", ".mcp.json", antigravity.name],
] as const) {
  test(`the boundary check rejects ${sibling} in ${directory}/${configFile}`, () => {
    const cwd = makeBoundaryFixture();

    try {
      const file = `${directory}/${configFile}`;
      const directorate = { args: ["-y", `${sibling}@latest`], command: "npx" };
      writeFileSync(
        path.join(cwd, file),
        JSON.stringify({ mcpServers: { directorate } })
      );

      const result = probeSync(
        [
          process.execPath,
          path.join(import.meta.dirname, "client-boundaries.ts"),
        ],
        { cwd }
      );

      assert.equal(result.exitCode, 1, result.stderr);
      assert.ok(result.stderr.includes(`${file}:1:`), result.stderr);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

for (const [directory, link] of [
  ["plugins/antigravity-directorate", "[launcher](../directorate/.mcp.json)"],
  ["plugins/antigravity-directorate", "[launcher](<../directorate/.mcp.json>)"],
  ["plugins/antigravity-directorate", "[launcher](<../directorate>)"],
  [
    "packages/antigravity-directorate",
    "[launcher](../../plugins/directorate/.mcp.json)",
  ],
  [
    "packages/antigravity-directorate",
    "[launcher](<../../plugins/directorate/.mcp.json>)",
  ],
  ["plugins/claude-directorate", "[launcher](../directorate/.mcp.json)"],
  ["plugins/claude-directorate", "[launcher](<../directorate/.mcp.json>)"],
] as const) {
  test(`the boundary check rejects a Codex directory alias (${link}) in ${directory}/README.md`, () => {
    const cwd = makeBoundaryFixture();

    try {
      const file = `${directory}/README.md`;
      writeFileSync(path.join(cwd, file), `See ${link}.\n`);

      const result = probeSync(
        [
          process.execPath,
          path.join(import.meta.dirname, "client-boundaries.ts"),
        ],
        { cwd }
      );

      assert.equal(result.exitCode, 1, result.stderr);
      assert.ok(result.stderr.includes(`${file}:1:`), result.stderr);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}
