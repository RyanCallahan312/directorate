import { readFileSync } from "node:fs";

// Turbo follows dependency edges and imports. A plugin's npx command, skill or
// documentation can also point at another client without importing it.
const clients = [
  {
    directory: "packages/antigravity-directorate",
    forbidden:
      /\b(?:claude|codex)\b|(?:^|[\s(["'`</\\])(?:\.\.|plugins)[/\\]directorate(?=$|[/\\"'`)>\s#?])/iu,
  },
  {
    directory: "plugins/antigravity-directorate",
    forbidden:
      /\b(?:claude|codex)\b|(?:^|[\s(["'`</\\])(?:\.\.|plugins)[/\\]directorate(?=$|[/\\"'`)>\s#?])/iu,
  },
  {
    directory: "plugins/claude-directorate",
    forbidden:
      /\b(?:antigravity|codex)\b|(?:^|[\s(["'`</\\])(?:\.\.|plugins)[/\\]directorate(?=$|[/\\"'`)>\s#?])/iu,
  },
  {
    directory: "packages/codex-directorate",
    forbidden: /\b(?:antigravity|claude)\b/iu,
  },
  {
    directory: "plugins/directorate",
    forbidden: /\b(?:antigravity|claude)\b/iu,
  },
];

const files = new Bun.Glob(
  "**/*.{json,jsonc,md,ts,tsx,mts,cts,js,jsx,mjs,cjs,yaml,yml,sh}"
);

const generated = /^(?:node_modules|dist|coverage|\.turbo|\.cache)[/\\]/u;

for (const { directory, forbidden } of clients) {
  for (const file of files.scanSync({ cwd: directory, dot: true })) {
    if (generated.test(file)) {
      continue;
    }

    const path = `${directory}/${file}`;
    const contents = readFileSync(path, "utf-8");
    const match = forbidden.exec(contents);

    if (match) {
      const line = contents.slice(0, match.index).split("\n").length;
      console.error(`${path}:${line}: unexpected reference to ${match[0]}`);
      process.exitCode = 1;
    }
  }
}
