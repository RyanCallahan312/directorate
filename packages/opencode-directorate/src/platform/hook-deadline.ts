import { Context, DateTime, Duration, Effect, Option, Schema } from "effect";

export const HOOK_DEADLINE = Duration.seconds(10);

const HookDeadline = Context.Reference<Option.Option<DateTime.Utc>>(
  "directorate/HookDeadline",
  { defaultValue: () => Option.none() }
);

export class HookDeadlinePassed extends Schema.TaggedError<
  HookDeadlinePassed,
  { readonly brand: unique symbol }
>()("HookDeadlinePassed", { waited: Schema.String }) {
  override get message() {
    return `${this.waited} did not answer within the hook's ${Duration.format(HOOK_DEADLINE)}`;
  }
}

export const asHook = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* hook() {
    if (Option.isSome(yield* HookDeadline)) {
      return yield* effect;
    }

    const now = yield* DateTime.now;

    const deadline = DateTime.mapEpochMillis(
      now,
      (started) => started + Duration.toMillis(HOOK_DEADLINE)
    );

    return yield* effect.pipe(
      Effect.provideService(HookDeadline, Option.some(deadline))
    );
  });

export const beforeHookDeadline =
  (waited: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* bounded() {
      const deadline = yield* HookDeadline;
      const now = yield* DateTime.now;

      const left = Option.match(deadline, {
        onNone: () => Duration.toMillis(HOOK_DEADLINE),
        onSome: (at) =>
          Math.max(0, DateTime.toEpochMillis(at) - DateTime.toEpochMillis(now)),
      });

      const done =
        left > 0
          ? yield* effect.pipe(Effect.timeoutOption(Duration.millis(left)))
          : Option.none<A>();

      return Option.isSome(done)
        ? done.value
        : yield* new HookDeadlinePassed({ waited });
    });

export const pastHookDeadline =
  <B>(outcome: B, instead: string) =>
  <A, E, R>(self: Effect.Effect<A, E | HookDeadlinePassed, R>) =>
    self.pipe(
      Effect.catchIf(Schema.is(HookDeadlinePassed), (cut) =>
        Effect.logWarning(`[directorate] ${cut.message}: ${instead}`).pipe(
          Effect.as(outcome)
        )
      )
    );
