import { runBunTests } from "../packages/opencode-directorate/test/ci/run.ts";

if (import.meta.main) {
  const { failure, stderr, stdout } = await runBunTests(process.argv.slice(2));

  process.stdout.write(stdout);
  process.stderr.write(stderr);

  if (failure !== undefined) {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
  }
}
