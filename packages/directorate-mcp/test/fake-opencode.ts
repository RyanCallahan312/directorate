import {
  Data,
  Array as Arr,
  Chunk,
  Clock,
  ConfigProvider,
  Context,
  Duration,
  Effect,
  HashSet,
  Layer,
  Option,
  Path,
  PlatformError,
  Record as Rec,
  Ref,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { OpenCode, SessionIdSchema } from "../src/opencode.ts";

/** What the fake server answers, as functions of the virtual time elapsed so a test scripts a review by advancing the clock. */
export interface Script {
  /** Holds a successful subprocess open until the scripted effect completes. */
  readonly beforeExit?: (call: RecordedCall) => Effect.Effect<void>;
  readonly children?: Readonly<Record<string, readonly string[]>>;
  /** Operations whose spawn hits a bug, as a defect. */
  readonly defects?: readonly string[];
  readonly executableMissing?: boolean;
  /** Forms awaiting an answer anywhere in the directory. */
  readonly forms?: readonly RecordedForm[];
  /** Operations answered with JSON of a shape no caller reads. */
  readonly garbled?: readonly string[];
  /** Operations whose command line never exits. */
  readonly hangs?: readonly string[];
  /** Sessions of the subagents running in the review's tree. */
  readonly jobs?: (elapsed: Duration.Duration) => readonly string[];
  /** Newest first, as the server lists them. */
  readonly messages?: (elapsed: Duration.Duration) => readonly object[];
  readonly queued?: (elapsed: Duration.Duration) => readonly string[];
  readonly refusals?: Readonly<Record<string, string>>;
  readonly running?: (elapsed: Duration.Duration) => readonly string[];
}

export const RecordedFormSchema = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
});

export type RecordedForm = typeof RecordedFormSchema.Type;

export const RecordedCallSchema = Schema.Struct({
  body: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  command: Schema.String,
  operation: Schema.String,
  params: Schema.Record(Schema.String, Schema.String),
});

export type RecordedCall = typeof RecordedCallSchema.Type;

export const SESSION = SessionIdSchema.make("ses_review");

export const DIRECTORY = "/work/repo";

export const user = (id: string) => ({ id, type: "user" });

export const synthetic = (id: string) => ({ id, type: "synthetic" });

export const assistant = (id: string, ...texts: readonly string[]) => ({
  content: [
    { text: "private reasoning", type: "reasoning" },
    ...texts.map((text) => ({ text, type: "text" })),
    { name: "subagent", type: "tool" },
  ],
  id,
  type: "assistant",
});

export const idle = (id: string, outcome = "succeeded") => ({
  id,
  outcome,
  time: { created: 0 },
  type: "idle",
});

export const failedIdle = (id: string, message: string) => ({
  ...idle(id, "failed"),
  error: { message, type: "unknown" },
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The JSON body OpenCode answers a refused request with. */
export const refusal = (tag: string, message: string) =>
  encodeJson(
    Schema.TaggedStruct(tag, { message: Schema.String }).make({ message })
  );

const ExecutableMissing = Schema.TaggedStruct("NotFound", {
  description: Schema.String,
  method: Schema.String,
  module: Schema.Literal("ChildProcess"),
});

const bytes = (text: string) => Stream.encodeText(Stream.make(text));

const handle = (
  exitCode: number,
  stdout: string,
  stderr = "",
  exited: Effect.Effect<void> = Effect.void
) =>
  ChildProcessSpawner.makeHandle({
    all: bytes(stdout + stderr),
    exitCode: Effect.as(exited, ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.as(
      exited,
      Data.taggedEnum<ChildProcessSpawner.ExitStatus>().Exited({
        code: ChildProcessSpawner.ExitCode(exitCode),
      })
    ),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    pid: ChildProcessSpawner.ProcessId(1),
    stderr: bytes(stderr),
    stdin: Sink.drain,
    stdout: bytes(stdout),
    unref: Effect.succeed(Effect.void),
  });

const decodeBody = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const decodePage = Schema.decodeUnknownEffect(
  Schema.Struct({
    cursor: Schema.optionalKey(Schema.FiniteFromString),
    limit: Schema.FiniteFromString,
  })
);

/** Reads an `opencode api <operation> [--param name=value]… [--data json]` command line back into a call. */
const recorded = Effect.fnUntraced(function* recorded(
  command: ChildProcess.StandardCommand
) {
  const [, operation = "", ...flags] = command.args.map(String);
  const pairs = Arr.chunksOf(flags, 2);

  const params = Rec.fromEntries(
    pairs
      .filter(([flag]) => flag === "--param")
      .map(([, value = ""]) => {
        const separator = value.indexOf("=");

        return [value.slice(0, separator), value.slice(separator + 1)] as const;
      })
  );

  const call: RecordedCall = { command: command.command, operation, params };

  return yield* Option.match(
    Arr.findFirst(pairs, ([flag]) => flag === "--data"),
    {
      onNone: () => Effect.succeed(call),
      onSome: ([, data = ""]) =>
        Effect.map(decodeBody(data), (body): RecordedCall => ({
          ...call,
          body,
        })),
    }
  );
});

const page = (messages: readonly object[], params: RecordedCall["params"]) =>
  Effect.map(decodePage(params), ({ cursor: start = 0, limit }) => ({
    cursor: {
      next: start + limit < messages.length ? String(start + limit) : null,
    },
    data: messages.slice(start, start + limit),
  }));

const located = (id: string) => ({
  data: { id, location: { directory: DIRECTORY }, title: "ignored" },
});

const answer = (
  script: Script,
  call: RecordedCall,
  elapsed: Duration.Duration,
  declined: HashSet.HashSet<string>
) => {
  const session = call.params["sessionID"] ?? "";

  const answers = {
    "experimental.job.list": Effect.sync(() => ({
      data: (script.jobs?.(elapsed) ?? []).map((childSessionID) => ({
        childSessionID,
        kind: "subagent",
        sessionID: SESSION,
        status: "running",
      })),
    })),
    // Why: like the server, the fake lists only the forms of the directory it is asked about.
    "form.list": Effect.sync(() => ({
      data: (script.forms ?? [])
        .filter(
          (form) =>
            call.params["location[directory]"] === DIRECTORY &&
            !HashSet.has(declined, form.id)
        )
        .map((form) => ({ ...form, title: "Which target?" })),
      location: { directory: call.params["location[directory]"] },
    })),
    "session.active": Effect.sync(() => ({
      data: Rec.fromIterableWith(script.running?.(elapsed) ?? [], (id) => [
        id,
        { type: "running" },
      ]),
    })),
    "session.create": Effect.succeed(located(SESSION)),
    "session.get": Effect.succeed(located(session)),
    "session.inbox.list": Effect.sync(() => ({
      data: (script.queued?.(elapsed) ?? []).includes(session)
        ? [{ type: "synthetic" }]
        : [],
    })),
    "session.list": Effect.sync(() => ({
      data: (script.children?.[call.params["parentID"] ?? ""] ?? []).map(
        (id) => ({ agent: "directorate_liaison", id })
      ),
    })),
    "session.message.list": Effect.suspend(() =>
      page(script.messages?.(elapsed) ?? [], call.params)
    ),
  } satisfies Record<string, Effect.Effect<object, Schema.SchemaError>>;

  // Why: like OpenCode, an operation with nothing to say prints nothing.
  return Option.match(Rec.get<string>(call.operation)(answers), {
    onNone: () => Effect.succeed(""),
    onSome: Effect.map(encodeJson),
  });
};

/** What a test may read back from the fake: every command line it was sent. */
export class CallLog extends Context.Service<
  CallLog,
  { readonly calls: Effect.Effect<readonly RecordedCall[]> }
>()("directorate-mcp/test/CallLog") {}

/** Everything the fake has been sent so far, oldest first. */
export const calls = Effect.gen(function* calls() {
  const log = yield* CallLog;

  return yield* log.calls;
}).pipe(Effect.withSpan("Directorate.calls"));

/** The calls of one operation the fake has been sent so far, oldest first. */
export const sent = (operation: string) =>
  calls.pipe(
    Effect.map((all) => all.filter((call) => call.operation === operation))
  );

/** One fake server under two tags: the spawner the code under test runs `opencode` with, and the log a test reads. */
const serverLayer = (script: Script) =>
  Layer.effectContext(
    Effect.gen(function* fakeServer() {
      const log = yield* Ref.make(Chunk.empty<RecordedCall>());
      const declined = yield* Ref.make(HashSet.empty<string>());

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* spawnFake() {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.sync(() => {
              throw new Error("the fake runs one command at a time");
            });
          }

          if (script.executableMissing === true) {
            return yield* PlatformError.systemError(
              ExecutableMissing.make({
                description: "spawn opencode ENOENT",
                method: "spawn",
                module: "ChildProcess",
              })
            );
          }

          const call = yield* Effect.orDie(recorded(command));
          yield* Ref.update(log, Chunk.append(call));

          if (script.defects?.includes(call.operation) === true) {
            return yield* Effect.sync(() => {
              throw new Error(`the fake crashed on ${call.operation}`);
            });
          }

          if (script.hangs?.includes(call.operation) === true) {
            return handle(0, "", "", Effect.never);
          }

          const refused = script.refusals?.[call.operation];

          if (refused !== undefined) {
            return handle(1, refused, "HTTP 404 Not Found\n");
          }

          if (script.garbled?.includes(call.operation) === true) {
            return handle(0, encodeJson({ unexpected: true }));
          }

          const declinedForm = call.params["formID"];

          if (declinedForm !== undefined) {
            yield* Ref.update(declined, HashSet.add(declinedForm));
          }

          const reply = yield* Effect.orDie(
            answer(
              script,
              call,
              Duration.millis(yield* Clock.currentTimeMillis),
              yield* Ref.get(declined)
            )
          );

          return handle(0, reply, "", script.beforeExit?.(call));
        })
      );

      return Context.empty().pipe(
        Context.add(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Context.add(
          CallLog,
          CallLog.of({ calls: Effect.map(Ref.get(log), Chunk.toReadonlyArray) })
        )
      );
    })
  );

/**
 * An `opencode api` double: it records each invocation and answers from the script, like the
 * real command line. `settings` are the environment variables the server reads.
 */
export const fakeOpenCode = (
  script: Script,
  settings: Readonly<Record<string, string>> = {}
) =>
  OpenCode.layer.pipe(
    Layer.provideMerge(serverLayer(script)),
    Layer.provideMerge(
      Layer.mergeAll(
        Path.layer,
        ConfigProvider.layer(ConfigProvider.fromUnknown(settings))
      )
    )
  );
