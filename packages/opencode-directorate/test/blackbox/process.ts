import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, Layer } from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import type { Recording, Roots } from "./recording.ts";

const cli = `
const [command, action, target] = process.argv.slice(1);
if (command === "session" && action === "export") {
  console.log(JSON.stringify({ info: { id: target }, messages: [] }));
} else if (command === "api" && action === "get" && target?.startsWith("/api/experimental/session/")) {
  console.log("data: {}\\n");
} else {
  process.exitCode = 1;
}`;

/** Real Git, but never connect an oracle to a live OpenCode server or GitHub. */
export const processLayer = (roots: Roots, trace: Recording) =>
  Layer.effect(
    ChildProcessSpawner,
    ChildProcessSpawner.pipe(
      Effect.map((native) => ({
        ...native,
        spawn: (request: ChildProcess.Command) =>
          Effect.suspend(() => {
            if (!ChildProcess.isStandardCommand(request)) {
              return Effect.die(
                new Error("Blackbox host expected a standard subprocess")
              );
            }

            const { args, command, options } = request;

            const env = {
              ...options.env,
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_CONFIG_NOSYSTEM: "1",
              HOME: roots.home,
            };

            trace.observe("process.spawn", String(options.cwd ?? command), {
              args,
              command,
            });

            if (command === "git") {
              return native.spawn(
                ChildProcess.make(command, args, { ...options, env })
              );
            }

            const program =
              command === "opencode" ? cli : "process.exitCode = 1";

            return native.spawn(
              ChildProcess.make(
                process.execPath,
                ["-e", program, "--", ...args],
                { ...options, env }
              )
            );
          }),
      }))
    )
  ).pipe(
    Layer.provide(
      NodeChildProcessSpawner.layer.pipe(
        Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
      )
    )
  );
