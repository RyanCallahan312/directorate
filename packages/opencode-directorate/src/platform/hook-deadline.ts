import { Clock, Context, Duration, Effect, Option, Schema } from "effect";

/** How long a hook's command may take, queueing included; and how long a whole hook may take, everything it waits on. */
export const HOOK_DEADLINE = Duration.seconds(10);

/**
 * When the hook running on this fiber must have answered, in epoch milliseconds: HOOK_DEADLINE after it began. None
 * outside a hook.
 */
const HookDeadline = Context.Reference<Option.Option<number>>(
  "directorate/HookDeadline",
  { defaultValue: () => Option.none() }
);

/** A wait on a hook path that its hook's deadline cut short: the hook goes on with its safe outcome instead. */
export class HookDeadlinePassed extends Schema.TaggedError<
  HookDeadlinePassed,
  { readonly brand: unique symbol }
>()("HookDeadlinePassed", { waited: Schema.String }) {
  override get message() {
    return `${this.waited} did not answer within the hook's ${Duration.format(HOOK_DEADLINE)}`;
  }
}

/**
 * Runs `effect` as a hook: everything it waits on through `beforeHookDeadline` shares one deadline, HOOK_DEADLINE from
 * now, or the deadline of the hook it already runs in.
 */
export const asHook = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* hook() {
    if (Option.isSome(yield* HookDeadline)) {
      return yield* effect;
    }

    const now = yield* Clock.currentTimeMillis;

    return yield* effect.pipe(
      Effect.provideService(
        HookDeadline,
        Option.some(now + Duration.toMillis(HOOK_DEADLINE))
      )
    );
  });

/**
 * A wait on a hook path, `waited` naming it: `effect`, or HookDeadlinePassed once the running hook's deadline passes
 * first (HOOK_DEADLINE from now outside a hook). A wait that starts with no time left fails at once, without running.
 */
export const beforeHookDeadline =
  (waited: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* bounded() {
      const deadline = yield* HookDeadline;
      const now = yield* Clock.currentTimeMillis;

      const left = Option.match(deadline, {
        onNone: () => Duration.toMillis(HOOK_DEADLINE),
        onSome: (at) => Math.max(0, at - now),
      });

      const done =
        left > 0
          ? yield* effect.pipe(Effect.timeoutOption(Duration.millis(left)))
          : Option.none<A>();

      return Option.isSome(done)
        ? done.value
        : yield* new HookDeadlinePassed({ waited });
    });

/**
 * A hook's safe side when the deadline cut a wait short: the cut is logged as a warning saying what the hook does
 * instead (`instead`), and the hook goes on with `outcome`.
 */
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
