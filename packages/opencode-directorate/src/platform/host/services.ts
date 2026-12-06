import type { Plugin } from "@opencode/plugin/effect";
import { Context, Effect, Predicate, Schema } from "effect";

export class Host extends Context.Service<Host, Plugin.Context>()(
  "directorate/Host"
) {}

export class HostCallFailed extends Schema.TaggedError<
  HostCallFailed,
  { readonly brand: unique symbol }
>()("HostCallFailed", { cause: Schema.Defect(), operation: Schema.String }) {
  override get message() {
    const detail = Predicate.isError(this.cause)
      ? this.cause.message
      : String(this.cause);

    return `${this.operation}: ${detail}`;
  }
}

export const hostCallFailed = (operation: string) => (cause: unknown) =>
  new HostCallFailed({ cause, operation });

export const adaptHostCall =
  (operation: string) =>
  <Args extends unknown[], A, E, R>(
    invoke: (...args: Args) => Effect.Effect<A, E, R>,
    ...args: Args
  ) =>
    invoke(...args).pipe(Effect.mapError(hostCallFailed(operation)));

export const submitHostPrompt = (
  host: Plugin.Context,
  prompt: Parameters<Plugin.Context["session"]["prompt"]>[0]
) =>
  adaptHostCall("submitting the command prompt")(
    host.session.prompt.bind(host.session),
    prompt
  ).pipe(Effect.asVoid);

export const ActivationAdmission = Context.Reference<{
  readonly admit: () => Effect.Effect<void, Error>;
  readonly serving: () => Effect.Effect<boolean>;
}>("directorate/Gate", {
  defaultValue: () => ({
    admit: () => Effect.void,
    serving: () => Effect.succeed(true),
  }),
});
