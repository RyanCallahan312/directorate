import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import codexMarketplace from "../.agents/plugins/marketplace.json" with { type: "json" };
import claudeMarketplace from "../.claude-plugin/marketplace.json" with { type: "json" };
import codex from "../packages/codex-directorate/package.json" with { type: "json" };
import { probeSync } from "../packages/opencode-directorate/test/process.ts";
import claudePlugin from "../plugins/claude-directorate/.claude-plugin/plugin.json" with { type: "json" };
import claudeMcp from "../plugins/claude-directorate/.mcp.json" with { type: "json" };
import claude from "../plugins/claude-directorate/package.json" with { type: "json" };
import codexPlugin from "../plugins/directorate/.codex-plugin/plugin.json" with { type: "json" };
import codexMcp from "../plugins/directorate/.mcp.json" with { type: "json" };

test("the marketplaces launch their public MCP packages", () => {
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
});

for (const file of [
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

for (const [directory, sibling] of [
  ["plugins/directorate", claude.name],
  ["plugins/claude-directorate", codex.name],
] as const) {
  test(`the boundary check rejects a sibling launcher in ${directory}/.mcp.json`, () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "directorate-launcher-"));

    try {
      for (const folder of [
        "packages/codex-directorate",
        "plugins/directorate",
        "plugins/claude-directorate",
      ]) {
        mkdirSync(path.join(cwd, folder), { recursive: true });
      }

      const file = `${directory}/.mcp.json`;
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
