import { Bytes, Duration, Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { decodeUtf8 } from "./utf8.ts";

const NotFoundSchema = Schema.Literal("NotFound");

const isNotFound = Schema.is(NotFoundSchema);

const OutputStreamSchema = Schema.Literals(["stdout", "stderr"]);

const isStdout = Schema.is(OutputStreamSchema.pick(["stdout"]));

class CommandError extends Schema.TaggedError<
  CommandError,
  { readonly brand: unique symbol }
>()("DirectorateCommandError", {
  code: Schema.optionalKey(Schema.Union([Schema.Int, NotFoundSchema])),
  message: Schema.String,
  overflow: Schema.optionalKey(OutputStreamSchema),
  stdout: Schema.optionalKey(Schema.Uint8Array),
}) {
  get notInstalled() {
    return isNotFound(this.code);
  }

  get stdoutExceeded() {
    return isStdout(this.overflow);
  }
}

const ChildIOOptionsSchema = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  maxOutputBytes: Schema.optionalKey(Schema.Finite),
});

const CommandOptionsSchema = ChildIOOptionsSchema.mapFields((fields) => ({
  ...fields,
  timeout: Schema.Finite,
}));

const ChildCommandOptionsSchema = ChildIOOptionsSchema.mapFields((fields) => ({
  ...fields,
  timeout: Schema.Duration,
}));

class ChildExitFailure extends Schema.TaggedError<
  ChildExitFailure,
  { readonly brand: unique symbol }
>()("ChildExitFailure", {
  code: Schema.Int,
  message: Schema.String,
  stdout: Schema.Uint8Array,
}) {}

class ChildExecutableNotFound extends Schema.TaggedError<
  ChildExecutableNotFound,
  { readonly brand: unique symbol }
>()("ChildExecutableNotFound", { message: Schema.String }) {}

class ChildPlatformFailure extends Schema.TaggedError<
  ChildPlatformFailure,
  { readonly brand: unique symbol }
>()("ChildPlatformFailure", { message: Schema.String }) {}

class ChildOutputOverflow extends Schema.TaggedError<
  ChildOutputOverflow,
  { readonly brand: unique symbol }
>()("ChildOutputOverflow", {
  message: Schema.String,
  overflow: OutputStreamSchema,
}) {}

class ChildDeadlineExpired extends Schema.TaggedError<
  ChildDeadlineExpired,
  { readonly brand: unique symbol }
>()("ChildDeadlineExpired", { message: Schema.String }) {}

const ChildFailureSchema = Schema.Union([
  ChildExitFailure,
  ChildExecutableNotFound,
  ChildPlatformFailure,
  ChildOutputOverflow,
  ChildDeadlineExpired,
]).pipe(Schema.toTaggedUnion("_tag"));

type ChildFailure = typeof ChildFailureSchema.Type;

export const isChildExitFailure = ChildFailureSchema.isAnyOf([
  "ChildExitFailure",
]);

export const isChildExecutableNotFound = ChildFailureSchema.isAnyOf([
  "ChildExecutableNotFound",
]);

const isChildOutputOverflow = ChildFailureSchema.isAnyOf([
  "ChildOutputOverflow",
]);

export const isChildStdoutOverflow = (error: ChildFailure) =>
  isChildOutputOverflow(error) && isStdout(error.overflow);

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

const emptyOutput = () => {
  const chunks: Uint8Array[] = [];

  return { bytes: 0, chunks };
};

const collectChildOutput = (
  name: typeof OutputStreamSchema.Type,
  limit: number
) =>
  Stream.runFoldEffect(emptyOutput, (acc, chunk: Uint8Array) => {
    if (acc.bytes + chunk.length > limit) {
      return Effect.fail(
        ChildOutputOverflow.make({
          message: `${name} exceeded ${limit} bytes`,
          overflow: name,
        })
      );
    }

    acc.chunks.push(chunk);
    acc.bytes += chunk.length;

    return Effect.succeed(acc);
  });

const spawnAndDrain = Effect.fnUntraced(function* spawnAndDrain(
  name: string,
  args: readonly string[],
  {
    cwd,
    env,
    maxOutputBytes = MAX_OUTPUT_BYTES,
  }: typeof ChildIOOptionsSchema.Type
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const child = yield* spawner.spawn(
    ChildProcess.make(name, args, {
      cwd,
      env,
      extendEnv: true,
      forceKillAfter: "1 second",
      killSignal: "SIGKILL",
      shell: false,
      stdin: "ignore",
    })
  );

  const { stdout, stderr, exitCode } = yield* Effect.all(
    {
      exitCode: child.exitCode,
      stderr: child.stderr.pipe(collectChildOutput("stderr", maxOutputBytes)),
      stdout: child.stdout.pipe(collectChildOutput("stdout", maxOutputBytes)),
    },
    { concurrency: 3 }
  );

  const output = Bytes.concat(stdout.chunks);

  if (exitCode === 0) {
    return output;
  }

  return yield* ChildExitFailure.make({
    code: exitCode,
    message:
      decodeUtf8(Bytes.concat(stderr.chunks)).trim() ||
      `exited with code ${exitCode}`,
    stdout: output,
  });
});

const childExecution = (
  name: string,
  args: readonly string[],
  options: typeof ChildIOOptionsSchema.Type
) =>
  spawnAndDrain(name, args, options).pipe(
    Effect.scoped,
    Effect.catchReason(
      "PlatformError",
      "NotFound",
      (reason) =>
        Effect.fail(ChildExecutableNotFound.make({ message: reason.message })),
      (_, error) =>
        Effect.fail(ChildPlatformFailure.make({ message: error.message }))
    )
  );

const withChildDeadlineFailure = (duration: Duration.Input, seconds: number) =>
  Effect.timeoutOrElse({
    duration,
    orElse: () =>
      Effect.fail(
        ChildDeadlineExpired.make({ message: `timed out after ${seconds}s` })
      ),
  });

export const runChildCommand = Effect.fn("Directorate.command")(
  function* runChildCommand(
    name: string,
    args: readonly string[],
    options: typeof ChildCommandOptionsSchema.Type
  ) {
    return yield* childExecution(name, args, options).pipe(
      withChildDeadlineFailure(
        options.timeout,
        Duration.toMillis(options.timeout) / 1000
      )
    );
  }
);

const asLegacyCommandError = ChildFailureSchema.match({
  ChildDeadlineExpired: ({ message }) => new CommandError({ message }),
  ChildExecutableNotFound: ({ message }) =>
    new CommandError({ code: NotFoundSchema.make("NotFound"), message }),
  ChildExitFailure: ({ code, message, stdout }) =>
    new CommandError({ code, message, stdout }),
  ChildOutputOverflow: ({ message, overflow }) =>
    new CommandError({ message, overflow }),
  ChildPlatformFailure: ({ message }) => new CommandError({ message }),
});

export const command = Effect.fn("Directorate.command")(function* command(
  name: string,
  args: readonly string[],
  options: typeof CommandOptionsSchema.Type
) {
  return yield* childExecution(name, args, options).pipe(
    withChildDeadlineFailure(options.timeout, options.timeout / 1000),
    Effect.mapError(asLegacyCommandError)
  );
});
