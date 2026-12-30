import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import {
  Effect,
  Fiber,
  FileSystem,
  Latch,
  Layer,
  Option,
  Path,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "vite";

import { THIRD_PARTY_NOTICES } from "../build.ts";
import { REVIEW_COMMAND } from "../src/review.ts";
import { TOOL_NAME } from "../src/server.ts";

const DIRECTIVE = "<Approved/Tolerated> — No Anomalies Verified";

// Why: with DIRECTORATE_OPENCODE_BIN=node, `node api <operation> …` runs this file from the server's working
// directory, so the real spawn path is exercised on every platform without a shell wrapper. It uses only globals so
// that Node accepts it as either module kind.
const FAKE_OPENCODE = `
const fs = process.getBuiltinModule("node:fs");
const [operation, ...flags] = process.argv.slice(2);
fs.appendFileSync("calls.ndjson", JSON.stringify([operation, ...flags]) + "\\n");
const answers = {
  "session.create": { data: { id: "ses_e2e", location: { directory: process.cwd() } } },
  "session.active": { data: {} },
  "session.message.list": {
    cursor: { next: null },
    data: [
      { id: "msg_3", outcome: "succeeded", type: "idle" },
      { content: [{ text: ${JSON.stringify(DIRECTIVE)}, type: "text" }], id: "msg_2", type: "assistant" },
      { id: "msg_1", type: "user" },
    ],
  },
};
const silent = ["session.command", "session.form.cancel"];
if (!silent.includes(operation)) {
  process.stdout.write(JSON.stringify(answers[operation] ?? { data: [] }));
}
`;

const INITIALIZE = 1;
const TOOL_CALL = 2;

const ReplySchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Finite),
    result: Schema.optionalKey(
      Schema.Struct({
        content: Schema.optionalKey(
          Schema.Array(Schema.Struct({ text: Schema.String }))
        ),
        instructions: Schema.optionalKey(Schema.String),
        isError: Schema.optionalKey(Schema.Boolean),
      })
    ),
  })
);

const CallSchema = Schema.fromJsonString(Schema.Array(Schema.String));

const PackageManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    bin: Schema.Record(Schema.String, Schema.String),
    files: Schema.Array(Schema.String),
    name: Schema.NonEmptyString,
    scripts: Schema.Struct({
      prepack: Schema.NonEmptyString,
    }),
  })
);

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

class BundleFailed extends Schema.TaggedError<
  BundleFailed,
  { readonly brand: unique symbol }
>()("BundleFailed", { message: Schema.String }) {}

class PackFailed extends Schema.TaggedError<
  PackFailed,
  { readonly brand: unique symbol }
>()("PackFailed", { message: Schema.String }) {}

class ServerSilent extends Schema.TaggedError<
  ServerSilent,
  { readonly brand: unique symbol }
>()("ServerSilent", { message: Schema.String }) {}

const nodeLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

const decodeReply = Schema.decodeEffect(ReplySchema);
const decodeCall = Schema.decodeEffect(CallSchema);
const decodeManifest = Schema.decodeEffect(PackageManifestSchema);
const isWindowsPlatform = Schema.is(Schema.Literal("win32"));
const NODE_SHEBANG = "#!/usr/bin/env node";

const runChecked = Effect.fnUntraced(function* runChecked(
  command: string,
  args: readonly string[],
  cwd: string
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd,
      extendEnv: true,
      stdin: "ignore",
    })
  );

  const [exitCode, stdout, stderr] = yield* Effect.all(
    [
      child.exitCode,
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
    ],
    { concurrency: 3 }
  );

  if (exitCode !== 0) {
    return yield* new PackFailed({
      message: `${command} ${args.join(" ")} exited ${exitCode}: ${stderr || stdout}`,
    });
  }

  return { stderr, stdout };
});

const converseWithCommand = Effect.fnUntraced(function* converseWithCommand(
  scratch: string,
  command: string,
  args: readonly string[]
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  yield* fs.writeFileString(path.join(scratch, "api"), FAKE_OPENCODE);

  const server = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd: scratch,
      env: { DIRECTORATE_OPENCODE_BIN: "node" },
      extendEnv: true,
    })
  );

  const stderr = yield* Effect.forkScoped(
    Stream.mkString(Stream.decodeText(server.stderr))
  );

  const conversation = [
    {
      id: INITIALIZE,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "bundle-test", version: "0" },
        protocolVersion: "2025-06-18",
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      id: TOOL_CALL,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { directory: scratch, request: "--scope local" },
        name: TOOL_NAME,
      },
    },
  ];

  // Why: closing stdin ends the server, so input stays open until the tool call is answered.
  const answered = yield* Latch.make();

  yield* Stream.fromIterable(conversation).pipe(
    Stream.map((message) => `${encodeMessage(message)}\n`),
    Stream.concat(Stream.fromEffectDrain(answered.await)),
    Stream.encodeText,
    Stream.run(server.stdin),
    Effect.forkScoped
  );

  const replies = yield* server.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect((line) => decodeReply(line)),
    Stream.takeUntil((reply) => reply.id === TOOL_CALL),
    Stream.runCollect
  );

  yield* Latch.open(answered);

  const result = replies.find((reply) => reply.id === TOOL_CALL)?.result;

  if (!result) {
    return yield* new ServerSilent({
      message: "the server closed its output before answering the tool call",
    });
  }

  const calls = yield* fs.stream(path.join(scratch, "calls.ndjson")).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect((line) => decodeCall(line)),
    Stream.runCollect
  );

  return {
    calls,
    exitCode: yield* server.exitCode,
    instructions: replies.find((reply) => reply.id === INITIALIZE)?.result
      ?.instructions,
    result,
    scratch,
    stderr: yield* Fiber.join(stderr),
  };
});

/** Bundles the server into a scratch directory and holds one tool call with it over stdio. */
const conversed = Effect.fnUntraced(function* converse(
  testDirectory: string,
  filename: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageRoot = path.dirname(testDirectory);

  const scratch = yield* fs.makeTempDirectoryScoped({
    prefix: "directorate-mcp-",
  });

  yield* Effect.tryPromise({
    catch: (cause) => new BundleFailed({ message: String(cause) }),
    try: async () =>
      await build({
        build: { outDir: path.join(scratch, "dist") },
        configFile: path.join(packageRoot, "vite.config.ts"),
        logLevel: "silent",
        root: packageRoot,
      }),
  });
  yield* fs.copyFile(
    path.join(packageRoot, "package.json"),
    path.join(scratch, "package.json")
  );

  // Why: Node is the runtime the bundle ships for, so the test runs it by name.
  return yield* converseWithCommand(scratch, "node", [
    path.join(scratch, filename),
  ]);
});

/** Packs the package via `prepack`, installs the tarball into a fresh consumer, and runs its installed bin under Node. */
const packedAndInstalled = Effect.fnUntraced(function* packAndInstall(
  testDirectory: string,
  filename: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageRoot = path.dirname(testDirectory);

  const manifest = yield* decodeManifest(
    yield* fs.readFileString(path.join(packageRoot, "package.json"))
  );

  const scratch = yield* fs.makeTempDirectoryScoped({
    prefix: "directorate-pack-",
  });

  const tarballs = path.join(scratch, "tarballs");
  const consumer = path.join(scratch, "consumer");
  const work = path.join(scratch, "work");
  yield* fs.makeDirectory(tarballs, { recursive: true });
  yield* fs.makeDirectory(consumer, { recursive: true });
  yield* fs.makeDirectory(work, { recursive: true });

  const packOutput = yield* runChecked(
    "bun",
    ["pm", "pack", "--cwd", packageRoot, "--destination", tarballs],
    packageRoot
  );

  const entries = yield* fs.readDirectory(tarballs);
  const archive = entries.find((entry) => entry.endsWith(".tgz"));

  if (archive === undefined) {
    return yield* new PackFailed({
      message: `bun pm pack produced no .tgz archive in ${tarballs}`,
    });
  }

  yield* fs.writeFileString(
    path.join(consumer, "package.json"),
    encodeMessage({ name: "directorate-consumer", private: true })
  );

  yield* runChecked(
    "bun",
    ["add", "--no-cache", path.join(tarballs, archive)],
    consumer
  );

  const installedRoot = path.join(
    consumer,
    "node_modules",
    ...manifest.name.split("/")
  );

  const notices = yield* fs
    .stream(path.join(installedRoot, "dist", THIRD_PARTY_NOTICES))
    .pipe(Stream.decodeText(), Stream.mkString);

  const installedEntry = path.join(installedRoot, filename);

  const shebang = yield* fs
    .stream(installedEntry)
    .pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);

  const binName = Object.keys(manifest.bin)[0] ?? "";
  const binShimDir = path.join(consumer, "node_modules", ".bin");
  const binEntries = yield* fs.readDirectory(binShimDir);

  // Why: on POSIX, launch the installed .bin shim directly so the executable bit and shebang are exercised.
  const conversation = isWindowsPlatform(process.platform)
    ? yield* converseWithCommand(work, "node", [installedEntry])
    : yield* converseWithCommand(work, path.join(binShimDir, binName), []);

  return {
    binEntries,
    binName,
    conversation,
    manifest,
    notices,
    packLog: `${packOutput.stdout}\n${packOutput.stderr}`,
    shebang: Option.getOrUndefined(shebang),
  };
});

export const testBundle = (
  testDirectory: string,
  filename: string,
  sessionTitle: string
) =>
  describe("the bundle", () => {
    it.live(
      "under Node: carries a review from stdin to the opencode command line and back",
      () =>
        Effect.gen(function* bundledReview() {
          const { calls, exitCode, instructions, result, scratch, stderr } =
            yield* conversed(testDirectory, filename);

          const reply = result.content?.[0]?.text ?? "";

          expect(instructions).toContain(TOOL_NAME);
          expect(instructions).toMatch(/code review requests/iu);
          expect(instructions).toContain("--scope local");
          expect(result.isError, reply).toBe(false);
          expect(reply.endsWith(DIRECTIVE), reply).toBe(true);
          expect(calls.slice(0, 2)).toStrictEqual([
            [
              "session.create",
              "--data",
              encodeMessage({
                location: { directory: scratch },
                title: sessionTitle,
              }),
            ],
            [
              "session.command",
              "--param",
              "sessionID=ses_e2e",
              "--data",
              encodeMessage({ name: REVIEW_COMMAND, text: "--scope local" }),
            ],
          ]);
          expect(stderr).toBe("");
          expect(exitCode).toBe(0);
        }).pipe(Effect.provide(nodeLayer))
    );

    it.live(
      "packed tarball: carries third-party Effect notices and installs a runnable bin",
      () =>
        Effect.gen(function* packedReview() {
          const {
            binEntries,
            binName,
            conversation,
            manifest,
            notices,
            packLog,
            shebang,
          } = yield* packedAndInstalled(testDirectory, filename);

          expect(manifest.scripts.prepack).toBe("bun run build");
          expect(packLog).toContain("vite build");
          expect(manifest.files).toContain(`dist/${THIRD_PARTY_NOTICES}`);
          expect(shebang).toBe(NODE_SHEBANG);
          expect(notices).toContain("## effect -");
          expect(notices).toContain("Copyright");
          expect(notices).toContain("Permission is hereby granted");
          expect(
            binEntries.some(
              (entry) =>
                entry === binName ||
                entry === `${binName}.exe` ||
                entry === `${binName}.bunx`
            )
          ).toBe(true);
          expect(conversation.result.isError).toBe(false);
          expect(
            (conversation.result.content?.[0]?.text ?? "").endsWith(DIRECTIVE)
          ).toBe(true);
          expect(conversation.stderr).toBe("");
          expect(conversation.exitCode).toBe(0);
        }).pipe(Effect.provide(nodeLayer))
    );
  });
