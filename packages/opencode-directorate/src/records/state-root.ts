import { Config, Context, Effect, Layer, Option, Path, Schema } from "effect";

export class StateRootUnavailable extends Schema.TaggedError<
  StateRootUnavailable,
  { readonly brand: unique symbol }
>()("StateRootUnavailable", {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

export const defaultStateRoot = Effect.gen(function* defaultStateRoot() {
  const path = yield* Path.Path;

  return yield* Config.NonEmptyString("XDG_STATE_HOME").pipe(
    Config.map((dir) => path.join(dir, "opencode-directorate")),
    Config.orElse(() =>
      Config.NonEmptyString("HOME").pipe(
        Config.orElse(() => Config.NonEmptyString("USERPROFILE")),
        Config.map((home) =>
          path.join(home, ".local", "state", "opencode-directorate")
        )
      )
    ),
    Config.option
  );
}).pipe(Effect.orDie, Effect.withSpan("Directorate.defaultStateRoot"));

export class StateRoot extends Context.Service<StateRoot, string>()(
  "directorate/StateRoot"
) {
  static readonly make = Effect.gen(function* make() {
    const custom = yield* Config.NonEmptyString("DIRECTORATE_STATE_DIR").pipe(
      Config.option,
      Effect.mapError(
        (cause) => new StateRootUnavailable({ cause, message: cause.message })
      )
    );

    const root = Option.isSome(custom) ? custom : yield* defaultStateRoot;

    return yield* Option.match(root, {
      onNone: () =>
        new StateRootUnavailable({
          message:
            "Cannot find a state directory: set DIRECTORATE_STATE_DIR, XDG_STATE_HOME, or HOME",
        }),
      onSome: Effect.succeed,
    });
  });
  static readonly layer = Layer.effect(this, this.make);
}
