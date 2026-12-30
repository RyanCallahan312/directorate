import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import {
  Cause,
  ConfigProvider,
  Exit,
  Layer,
  Logger,
  Predicate,
  Record as Rec,
  Runtime,
  Schema,
} from "effect";

import { OpenCode } from "#opencode.ts";
import { serverLayer } from "#server.ts";

const isWindowsPlatform = Schema.is(Schema.Literal("win32"));

// Why: Effect's default ConfigProvider spreads process.env into an ordinary object, losing
// Windows' case-insensitive lookup (e.g. `Path` vs `PATH`). Normalize keys at the composition root.
const runtimeConfigProvider = isWindowsPlatform(process.platform)
  ? ConfigProvider.fromEnv({
      env: Rec.fromEntries(
        Object.entries(process.env).flatMap(([key, value]) =>
          value === undefined ? [] : [[key.toUpperCase(), value]]
        )
      ),
    }).pipe(
      ConfigProvider.mapInput((segments) =>
        segments.map((segment) =>
          Predicate.isString(segment) ? segment.toUpperCase() : segment
        )
      )
    )
  : ConfigProvider.fromEnv();

const platformLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

// Why: a client ends a stdio server by closing its input, which interrupts the launch. That is a clean exit.
const teardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
    onExit(0);
  } else {
    Runtime.defaultTeardown(exit, onExit);
  }
};

const ServerOptions = Schema.Struct({
  sessionTitle: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
});

/** Each client owns its session label and the version advertised over MCP. */
export const runServer = (options: typeof ServerOptions.Type) => {
  serverLayer(options.sessionTitle, options.version).pipe(
    Layer.provide(OpenCode.layer),
    Layer.provide(Layer.merge(platformLayer, NodeStdio.layer)),
    Layer.provide(ConfigProvider.layer(runtimeConfigProvider)),
    // Why: stdout carries the protocol, so every log line goes to stderr.
    Layer.provide(Layer.succeed(Logger.LogToStderr, true)),
    Layer.launch,
    NodeRuntime.runMain({ teardown })
  );
};
