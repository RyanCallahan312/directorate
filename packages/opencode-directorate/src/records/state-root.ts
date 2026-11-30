import { Config, Context, Effect, Layer, Option, Path } from "effect";

/**
 * The default state root, when the environment names one: $XDG_STATE_HOME/opencode-directorate, else
 * ~/.local/state/opencode-directorate. The single-server lease covers it even when DIRECTORATE_STATE_DIR moves the
 * seals elsewhere.
 */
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
}).pipe(Effect.orDie);

/** Where seals live: DIRECTORATE_STATE_DIR, else the default state root. */
export class StateRoot extends Context.Service<StateRoot, string>()(
  "directorate/StateRoot"
) {
  static readonly layer = Layer.effect(
    StateRoot,
    Effect.gen(function* layer() {
      const custom = yield* Config.NonEmptyString("DIRECTORATE_STATE_DIR").pipe(
        Config.option
      );

      const root = Option.isSome(custom) ? custom : yield* defaultStateRoot;

      return yield* Option.match(root, {
        onNone: () =>
          Effect.die(
            new Error(
              "Cannot find a state directory: set DIRECTORATE_STATE_DIR, XDG_STATE_HOME, or HOME"
            )
          ),
        onSome: Effect.succeed,
      });
    }).pipe(Effect.orDie)
  );
}
