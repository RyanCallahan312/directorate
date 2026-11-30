import { spawnSync } from "node:child_process";

for (const script of ["check-links", "verify-apis", "typecheck-examples"]) {
  const result = spawnSync(
    "bun",
    [`.agents/skills/effect-ts/scripts/${script}.ts`],
    {
      encoding: "utf-8",
      stdio: ["ignore", "inherit", "pipe"],
    }
  );

  if (result.stderr) {
    process.stderr.write(result.stderr);
  }

  if (result.error) {
    console.error(result.error);
  }

  if (result.status !== 0 || result.stderr) {
    console.error(`Effect skill: ${script} failed or emitted a diagnostic.`);
    process.exitCode = result.status || 1;
    break;
  }
}
