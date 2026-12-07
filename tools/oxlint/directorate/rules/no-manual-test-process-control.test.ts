import { RuleTester } from "oxlint/plugins-dev";

import { noManualTestProcessControlRule } from "./no-manual-test-process-control.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

tester.run(
  "directorate/no-manual-test-process-control",
  noManualTestProcessControlRule,
  {
    invalid: [
      'process.kill(-pid, "SIGKILL");',
      "process.kill(-child.pid, 0);",
      "process.kill(0, 0);",
      'process.kill(pid, "SIGTERM");',
      'process.kill(pid, "SIGINT");',
      'process.kill(pid, "SIGHUP");',
      "process.kill(pid, 9);",
      "process.kill(pid);",
      'const kill = process.kill; kill(-pid, "SIGTERM");',
      'const { kill: send } = process; send(pid, "SIGINT");',
      'import { kill as send } from "node:process"; send(pid, 15);',
      'import proc from "process"; proc["kill"](0, 0);',
      'Bun.spawn(["/usr/bin/pkill", "-f", "opencode"]);',
      'Bun.spawn({ cmd: ["/usr/bin/kill", "-9", "--", "-123"] });',
      'runAsync(["/bin/sh", "-ec", "echo ready; killall opencode"]);',
      'import { execFile as run } from "node:child_process"; run("/bin/sh", ["-c", "pkill opencode"]);',
      'exec("kill -9 -123");',
      'exec("kill -9 -" + pid);',
      `Bun.$\`kill -9 -\${pid}\`;`,
    ].map((code) => ({ code, errors: [{ messageId: "owned" }] })),
    valid: [
      "process.kill(pid, 0);",
      'import { kill as probe } from "node:process"; const check = probe; check(child.pid, 0);',
      "const noSignal = 0; process.kill(child.pid, noSignal);",
      'const process = { kill() {} }; process.kill(-1, "SIGTERM");',
      'const fixtureSource = "process.kill(-pid, 0)";',
      'Bun.spawn(["echo", "pkill", "killall"]);',
      "function build($) { $`echo nothing; killall documentation`; }",
      'runAsync(["sh", "-c", "echo ready; printf killall"]);',
      "Bun.$`echo killall`;",
      'const child = spawnOwned(["fixture"]); await child.close("SIGTERM");',
    ],
  }
);
