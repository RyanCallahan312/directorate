import {
  Fiber,
  Function,
  Cause,
  Effect,
  Exit,
  Option,
  Predicate,
  Schema,
} from "effect";

import { backend, configure, SettingsError } from "#settings/configure-flow.ts";
import type { Backend, Dialogs } from "#settings/configure-flow.ts";
import { SettingsFailureSchema } from "#settings/file.ts";
import type { SettingsView, WriteInput, WriteResult } from "#settings/rpc.ts";

export { isWarning } from "#settings/configure-flow.ts";

export const CONFIGURE_DESCRIPTION =
  "Default review scope and mode, Directorate Seats (panel models) and thinking levels, time budgets, and disabled lenses";

const rejectionOf = Schema.decodeUnknownOption(
  Schema.Struct({ data: Schema.Struct({ reason: SettingsFailureSchema }) })
);

const hostError = (cause: unknown) => {
  const message = Predicate.hasProperty(cause, "message")
    ? String(cause.message)
    : String(cause);

  return Option.match(rejectionOf(cause), {
    onNone: () => new SettingsError({ message }),
    onSome: ({ data }) => new SettingsError({ message, reason: data.reason }),
  });
};

export const fromHost = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({ catch: hostError, try: call });

export const showToast = (show: () => void) =>
  Effect.try({ catch: hostError, try: show });

export const rpcBackend = <O>(
  rpc: {
    readonly settings: (input: undefined, options: O) => Promise<SettingsView>;
    readonly write: (input: WriteInput, options: O) => Promise<WriteResult>;
  },
  options: O
) =>
  backend(fromHost(rpc.settings.bind(rpc, undefined, options)), (input) =>
    fromHost(rpc.write.bind(rpc, input, options))
  );

const configuration = (
  dialogs: Dialogs,
  directorate: Backend,
  signal?: AbortSignal
) => {
  const program = configure(dialogs, directorate).pipe(
    Effect.catchTag("DirectorateSettingsError", ({ message }) =>
      dialogs.alert({
        description: message,
        title: "The Directorate // Settings",
      })
    )
  );

  return Effect.suspend(() =>
    Fiber.await(Effect.runFork(program, { signal }))
  ).pipe(Effect.flatMap(finishConfiguration));
};

const finishConfiguration = (exit: Exit.Exit<void, SettingsError>) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
    return Effect.void;
  }

  return Effect.sync(() => {
    throw new Error(Cause.pretty(exit.cause), {
      cause: Cause.squash(exit.cause),
    });
  });
};

export const configureFromHost = Function.flow(
  configuration,
  Effect.runPromise<Effect.Success<ReturnType<typeof configuration>>, never>
);
