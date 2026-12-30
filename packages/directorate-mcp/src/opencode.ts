import {
  Config,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const SessionIdSchema = Schema.String.check(
  Schema.isPattern(/^ses_\w+$/u)
).pipe(Schema.brand("SessionId"));

export type SessionId = typeof SessionIdSchema.Type;

export class OpenCodeUnavailable extends Schema.TaggedError<
  OpenCodeUnavailable,
  { readonly brand: unique symbol }
>()("OpenCodeUnavailable", { message: Schema.String }) {}

const isMissingCommand = Schema.is(Schema.Literal("CommandNotFoundError"));

const isSettledForm = Schema.is(
  Schema.Literals(["FormAlreadySettledError", "FormNotFoundError"])
);

const isNotFound = Schema.is(Schema.Literal("NotFoundError"));

export class ApiRejected extends Schema.TaggedError<
  ApiRejected,
  { readonly brand: unique symbol }
>()("ApiRejected", {
  kind: Schema.String,
  message: Schema.String,
  operation: Schema.String,
}) {
  get commandMissing() {
    return isMissingCommand(this.kind);
  }

  formAlreadySettled(form: string) {
    // Compat: older servers report a generic not-found error naming the form.
    return (
      isSettledForm(this.kind) ||
      (isNotFound(this.kind) && this.message === `Form not found: ${form}`)
    );
  }
}

export class UnexpectedReply extends Schema.TaggedError<
  UnexpectedReply,
  { readonly brand: unique symbol }
>()("UnexpectedReply", {
  message: Schema.String,
  operation: Schema.String,
}) {}

export const isOpenCodeFailure = Schema.is(
  Schema.Union([ApiRejected, OpenCodeUnavailable, UnexpectedReply])
);

/** One `opencode api` invocation: an OpenAPI operation, its path and query parameters, and a JSON body. */
class ApiCall extends Schema.Class<ApiCall, { readonly brand: unique symbol }>(
  "directorate-mcp/ApiCall"
)({
  body: Schema.optionalKey(Schema.String),
  deadline: Schema.optionalKey(Schema.Duration),
  operation: Schema.String,
  params: Schema.Record(Schema.String, Schema.String),
}) {}

const CALL_DEADLINE = Duration.seconds(30);

// Why: a command waits for the plugin's activation and, on a standby server, for Directorate's own admission.
const COMMAND_DEADLINE = Duration.seconds(150);

const CHILD_PAGE = "200";
const MESSAGE_PAGE = "50";

const decodeRejection = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.optionalKey(Schema.Unknown),
      message: Schema.optionalKey(Schema.Unknown),
    }).pipe(Schema.encodeKeys({ kind: "_tag" }))
  )
);

const SessionRefSchema = Schema.Struct({ id: SessionIdSchema });

const SessionSchema = Schema.Struct({
  id: SessionIdSchema,
  location: Schema.Struct({ directory: Schema.String }),
});

const JobSchema = Schema.Struct({
  childSessionID: Schema.optionalKey(SessionIdSchema),
  sessionID: SessionIdSchema,
});

// Compat: a form that belongs to no session carries the sentinel "global" where a session id would be.
const FormSchema = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
});

const CreateSessionSchema = Schema.fromJsonString(
  Schema.Struct({
    location: Schema.Struct({ directory: Schema.String }),
    title: Schema.String,
  })
);

const RunCommandSchema = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, text: Schema.String })
);

const encodeCreateSession = Schema.encodeEffect(CreateSessionSchema);
const encodeRunCommand = Schema.encodeEffect(RunCommandSchema);

const TextPartSchema = Schema.Struct({
  text: Schema.String,
  type: Schema.Literal("text"),
});

const AssistantMessageSchema = Schema.Struct({
  content: Schema.Array(
    Schema.Union([TextPartSchema, Schema.Struct({ type: Schema.String })])
  ),
  id: Schema.NonEmptyString,
  type: Schema.Literal("assistant"),
});

const OutcomeSchema = Schema.Literals(["succeeded", "failed", "interrupted"]);

const IdleMessageSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
  id: Schema.NonEmptyString,
  outcome: OutcomeSchema,
  type: Schema.Literal("idle"),
});

const UserMessageSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("user"),
});

const MessageSchema = Schema.Union([
  AssistantMessageSchema,
  IdleMessageSchema,
  UserMessageSchema,
  Schema.Struct({ id: Schema.NonEmptyString, type: Schema.String }),
]);

export type Message = typeof MessageSchema.Type;

const MessagePageSchema = Schema.Struct({
  cursor: Schema.Struct({
    next: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  data: Schema.Array(MessageSchema),
});

const isTextPart = Schema.is(TextPartSchema);

export const isAssistantMessage = Schema.is(AssistantMessageSchema);
export const isIdleMessage = Schema.is(IdleMessageSchema);
export const isUserMessage = Schema.is(UserMessageSchema);
export const isSucceeded = Schema.is(OutcomeSchema.pick(["succeeded"]));

export const messageText = (message: typeof AssistantMessageSchema.Type) =>
  message.content
    .flatMap((part) => (isTextPart(part) ? [part.text] : []))
    .join("")
    .trim();

const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

export class ResolvedCommand extends Schema.Class<
  ResolvedCommand,
  { readonly brand: unique symbol }
>("directorate-mcp/ResolvedCommand")({
  command: Schema.String,
  prefixArgs: Schema.Array(Schema.String),
}) {}

const isWindowsPlatform = Schema.is(Schema.Literal("win32"));

const ResolveEnvironmentSchema = Schema.Struct({
  isWindows: Schema.Boolean,
  nodeBin: Schema.String,
  pathEnv: Schema.String,
});

const WIN_BATCH_EXTENSION = /\.(?:cmd|bat)$/iu;
const WIN_NATIVE_EXTENSION = /\.(?:exe|com)$/iu;

const WIN_CMD_EXE_SHIM =
  /"%~?dp0%\\?(?<target>[^"\r\n]+\.(?:exe|com))"\s+%\*/iu;

const WIN_CMD_NODE_SHIM =
  /(?:"%_prog%"|node(?:\.exe)?)\s+"%~?dp0%\\?(?<target>[^"\r\n]+)"\s+%\*/iu;

const resolveRelativeTo = (
  baseDir: string,
  target: string,
  join: (...segments: readonly string[]) => string
) => join(baseDir, ...target.split(/[\\/]+/u).filter((part) => part !== ""));

const stripWrappingQuotes = (entry: string) =>
  entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;

const isExplicitPath = (executable: string) =>
  executable.includes("/") ||
  executable.includes("\\") ||
  /^[A-Za-z]:/u.test(executable);

const fileExists = Effect.fn("OpenCode.fileExists")(function* fileExists(
  candidate: string
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
});

const unwrapWindowsShim = Effect.fn("OpenCode.unwrapWindowsShim")(
  function* unwrapWindowsShim(
    shimPath: string,
    nodeBin: string,
    unavailable: (reason: string) => OpenCodeUnavailable
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const contents = yield* fs
      .readFileString(shimPath)
      .pipe(Effect.catchTag("PlatformError", () => Effect.undefined));

    if (contents === undefined) {
      return yield* unavailable(
        `${shimPath} is a Windows batch shim that could not be read; set DIRECTORATE_OPENCODE_BIN to the native opencode.exe path`
      );
    }

    const shimDir = path.dirname(shimPath);
    const exeTarget = WIN_CMD_EXE_SHIM.exec(contents)?.groups?.["target"];

    if (exeTarget !== undefined) {
      const resolved = resolveRelativeTo(shimDir, exeTarget, path.resolve);

      if (yield* fileExists(resolved)) {
        return ResolvedCommand.make({ command: resolved, prefixArgs: [] });
      }
    }

    const nodeTarget = WIN_CMD_NODE_SHIM.exec(contents)?.groups?.["target"];

    if (nodeTarget !== undefined) {
      const resolved = resolveRelativeTo(shimDir, nodeTarget, path.resolve);

      if (yield* fileExists(resolved)) {
        return ResolvedCommand.make({
          command: nodeBin,
          prefixArgs: [resolved],
        });
      }
    }

    return yield* unavailable(
      `${shimPath} is a Windows batch shim that cannot be spawned directly without a shell; point DIRECTORATE_OPENCODE_BIN at the native opencode.exe executable`
    );
  }
);

/**
 * Resolves the OpenCode command for shell-free argument-vector spawning.
 * On Windows, unwraps npm `.cmd`/`.bat` shims (whether explicitly configured or found on `PATH`)
 * to their underlying native executable or Node entrypoint so `shell: false` stays enforced.
 */
export const resolveOpenCodeCommand = Effect.fn("OpenCode.resolveCommand")(
  function* resolveOpenCodeCommand(
    executable: string,
    environment: typeof ResolveEnvironmentSchema.Type
  ) {
    const path = yield* Path.Path;

    const unavailable = (reason: string) =>
      new OpenCodeUnavailable({
        message: `Could not run \`${executable} api\`: ${reason}. Install OpenCode, or set DIRECTORATE_OPENCODE_BIN to its absolute path.`,
      });

    if (!environment.isWindows) {
      return ResolvedCommand.make({ command: executable, prefixArgs: [] });
    }

    if (WIN_BATCH_EXTENSION.test(executable)) {
      if (yield* fileExists(executable)) {
        return yield* unwrapWindowsShim(
          executable,
          environment.nodeBin,
          unavailable
        );
      }

      return ResolvedCommand.make({ command: executable, prefixArgs: [] });
    }

    if (WIN_NATIVE_EXTENSION.test(executable)) {
      return ResolvedCommand.make({ command: executable, prefixArgs: [] });
    }

    if (isExplicitPath(executable)) {
      for (const extension of [".exe", ".com"] as const) {
        const candidate = `${executable}${extension}`;

        if (yield* fileExists(candidate)) {
          return ResolvedCommand.make({ command: candidate, prefixArgs: [] });
        }
      }

      for (const extension of [".cmd", ".bat"] as const) {
        const candidate = `${executable}${extension}`;

        if (yield* fileExists(candidate)) {
          return yield* unwrapWindowsShim(
            candidate,
            environment.nodeBin,
            unavailable
          );
        }
      }

      return ResolvedCommand.make({ command: executable, prefixArgs: [] });
    }

    const searchDirs = environment.pathEnv
      .split(";")
      .map((entry) => stripWrappingQuotes(entry.trim()))
      .filter((entry) => entry !== "");

    let firstShimFailure: Option.Option<OpenCodeUnavailable> = Option.none();

    for (const dir of searchDirs) {
      for (const extension of [".exe", ".com"] as const) {
        const candidate = path.join(dir, `${executable}${extension}`);

        if (yield* fileExists(candidate)) {
          return ResolvedCommand.make({ command: candidate, prefixArgs: [] });
        }
      }

      for (const extension of [".cmd", ".bat"] as const) {
        const candidate = path.join(dir, `${executable}${extension}`);

        if (yield* fileExists(candidate)) {
          const outcome = yield* Effect.result(
            unwrapWindowsShim(candidate, environment.nodeBin, unavailable)
          );

          if (Result.isSuccess(outcome)) {
            return outcome.success;
          }

          firstShimFailure = Option.orElse(firstShimFailure, () =>
            Option.some(outcome.failure)
          );
        }
      }
    }

    return yield* Option.match(firstShimFailure, {
      onNone: () =>
        Effect.succeed(
          ResolvedCommand.make({ command: executable, prefixArgs: [] })
        ),
      onSome: Effect.fail,
    });
  }
);

const make = Effect.gen(function* makeOpenCode() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const executable = yield* Config.String("DIRECTORATE_OPENCODE_BIN").pipe(
    Config.withDefault("opencode")
  );

  const pathEnv = yield* Config.String("PATH").pipe(
    Config.orElse(() => Config.String("Path")),
    Config.orElse(() => Config.String("path")),
    Config.withDefault("")
  );

  const resolvedCommand = yield* Effect.result(
    resolveOpenCodeCommand(executable, {
      isWindows: isWindowsPlatform(process.platform),
      nodeBin: process.execPath,
      pathEnv,
    })
  );

  const unavailable = (reason: string) =>
    new OpenCodeUnavailable({
      message: `Could not run \`${executable} api\`: ${reason}. Install OpenCode, or set DIRECTORATE_OPENCODE_BIN to its absolute path.`,
    });

  const run = Effect.fn("OpenCode.spawn")(function* run(request: ApiCall) {
    const resolved = yield* Effect.fromResult(resolvedCommand);

    const requestItems =
      request.body === undefined ? [] : ["--data", request.body];

    const child = yield* spawner.spawn(
      ChildProcess.make(
        resolved.command,
        [
          ...resolved.prefixArgs,
          "api",
          request.operation,
          ...Object.entries(request.params).flatMap(([name, value]) => [
            "--param",
            `${name}=${value}`,
          ]),
          ...requestItems,
        ],
        {
          extendEnv: true,
          forceKillAfter: "1 second",
          shell: false,
          stdin: "ignore",
        }
      )
    );

    const { exitCode, stderr, stdout } = yield* Effect.all(
      {
        exitCode: child.exitCode,
        stderr: text(child.stderr),
        stdout: text(child.stdout),
      },
      { concurrency: 3 }
    );

    if (exitCode === 0) {
      return stdout;
    }

    const rejection = Option.getOrUndefined(decodeRejection(stdout));

    return yield* new ApiRejected({
      kind: Predicate.isString(rejection?.kind)
        ? rejection.kind
        : "UnknownError",
      message: Predicate.isString(rejection?.message)
        ? rejection.message
        : stdout.trim() || stderr.trim() || `exited with code ${exitCode}`,
      operation: request.operation,
    });
  });

  const tell = Effect.fn("OpenCode.call")(function* tell(request: ApiCall) {
    return yield* run(request).pipe(
      Effect.scoped,
      Effect.catchTag("PlatformError", (failure) =>
        Effect.fail(unavailable(failure.message))
      ),
      Effect.timeoutOrElse({
        duration: request.deadline ?? CALL_DEADLINE,
        orElse: () =>
          Effect.fail(
            unavailable(`${request.operation} did not answer in time`)
          ),
      })
    );
  });

  const ask = Effect.fn("OpenCode.decodeReply")(function* ask<A, I>(
    request: ApiCall,
    schema: Schema.Codec<A, I>
  ) {
    const reply = yield* tell(request);

    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      reply
    ).pipe(
      Effect.mapError(
        (issue) =>
          new UnexpectedReply({
            message: issue.message,
            operation: request.operation,
          })
      )
    );
  });

  const messagePage = Effect.fn("OpenCode.messagePage")(
    (session: SessionId, cursor: Option.Option<string>) =>
      ask(
        ApiCall.make({
          operation: "session.message.list",
          params: {
            limit: MESSAGE_PAGE,
            sessionID: session,
            ...Option.match(cursor, {
              onNone: () => ({ order: "desc" }),
              onSome: (next) => ({ cursor: next }),
            }),
          },
        }),
        MessagePageSchema
      )
  );

  return {
    childSessions: Effect.fn("OpenCode.childSessions")(function* childSessions(
      session: SessionId
    ) {
      const { data } = yield* ask(
        ApiCall.make({
          operation: "session.list",
          params: { limit: CHILD_PAGE, parentID: session },
        }),
        Schema.Struct({ data: Schema.Array(SessionRefSchema) })
      );

      return data.map((child) => child.id);
    }),

    /** Background jobs in the session's tree that are running or whose result the owner has not consumed. */
    backgroundJobs: Effect.fn("OpenCode.backgroundJobs")(
      function* backgroundJobs(session: SessionId) {
        const { data } = yield* ask(
          ApiCall.make({
            operation: "experimental.job.list",
            params: { descendants: "true", sessionID: session },
          }),
          Schema.Struct({ data: Schema.Array(JobSchema) })
        );

        return data;
      }
    ),

    createSession: Effect.fn("OpenCode.createSession")(function* createSession(
      directory: string,
      title: string
    ) {
      const { data } = yield* ask(
        ApiCall.make({
          body: yield* encodeCreateSession({
            location: { directory },
            title,
          }).pipe(Effect.orDie),
          operation: "session.create",
          params: {},
        }),
        Schema.Struct({ data: SessionSchema })
      );

      return data;
    }),

    /** Declines a form on the asker's behalf. A form someone else already settled stays as it is. */
    declineForm: Effect.fn("OpenCode.declineForm")(function* declineForm(
      session: string,
      form: string,
      message: string
    ) {
      yield* tell(
        ApiCall.make({
          operation: "session.form.cancel",
          params: { formID: form, message, sessionID: session },
        })
      ).pipe(
        Effect.catchTag("ApiRejected", (failure) =>
          failure.formAlreadySettled(form) ? Effect.void : Effect.fail(failure)
        )
      );
    }),

    /** The session's messages from the newest back to its latest user prompt, inclusive. */
    latestExchange: (session: SessionId) =>
      Stream.paginate(Option.none<string>(), (cursor) =>
        Effect.map(
          messagePage(session, cursor),
          (page) =>
            [
              page.data,
              Option.map(Option.fromNullishOr(page.cursor.next), Option.some),
            ] as const
        )
      ).pipe(
        Stream.takeUntil(isUserMessage),
        Stream.withSpan("OpenCode.latestExchange")
      ),

    /** Every form awaiting an answer in the directory, whichever session asked. */
    openForms: Effect.fn("OpenCode.openForms")(function* openForms(
      directory: string
    ) {
      const { data } = yield* ask(
        ApiCall.make({
          operation: "form.list",
          params: { "location[directory]": directory },
        }),
        Schema.Struct({ data: Schema.Array(FormSchema) })
      );

      return data;
    }),

    queuedInputs: Effect.fn("OpenCode.queuedInputs")(function* queuedInputs(
      session: SessionId
    ) {
      const { data } = yield* ask(
        ApiCall.make({
          operation: "session.inbox.list",
          params: { sessionID: session },
        }),
        Schema.Struct({ data: Schema.Array(Schema.Struct({})) })
      );

      return data.length;
    }),

    runCommand: Effect.fn("OpenCode.runCommand")(function* runCommand(
      session: SessionId,
      name: string,
      argumentsText: string
    ) {
      yield* tell(
        ApiCall.make({
          body: yield* encodeRunCommand({
            name,
            text: argumentsText,
          }).pipe(Effect.orDie),
          deadline: COMMAND_DEADLINE,
          operation: "session.command",
          params: { sessionID: session },
        })
      );
    }),

    session: Effect.fn("OpenCode.session")(function* session(id: SessionId) {
      const { data } = yield* ask(
        ApiCall.make({
          operation: "session.get",
          params: { sessionID: id },
        }),
        Schema.Struct({ data: SessionSchema })
      );

      return data;
    }),

    runningSessions: Effect.fn("OpenCode.runningSessions")(
      function* runningSessions() {
        const { data } = yield* ask(
          ApiCall.make({ operation: "session.active", params: {} }),
          Schema.Struct({
            data: Schema.Record(Schema.String, Schema.Struct({})),
          })
        );

        return new Set(Object.keys(data));
      }
    ),
  };
});

/** OpenCode's running server, reached through the `opencode api` command: the one seam for this package's I/O. */
export class OpenCode extends Context.Service<
  OpenCode,
  Effect.Success<typeof make>
>()("directorate-mcp/OpenCode") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
