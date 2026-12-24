import { Effect, Ref } from "effect";

export const activationRegistration = Effect.gen(
  function* activationRegistration() {
    const drains: Effect.Effect<void>[] = [];
    const quiet: (() => boolean)[] = [];
    const closers: Effect.Effect<void>[] = [];
    const inFlight = yield* Ref.make(0);

    const drain = Effect.suspend(() =>
      Effect.all(drains, { concurrency: "unbounded", discard: true })
    );

    const closeIngress = Effect.suspend(() =>
      Effect.all(closers, { concurrency: "unbounded", discard: true })
    );

    const beforeClose = (effect: Effect.Effect<void>) =>
      Effect.sync(() => {
        closers.push(effect);
      });

    const watch = (probe: () => boolean) =>
      Effect.sync(() => {
        quiet.push(probe);
      });

    const registerFamily = (
      drainFamily: Effect.Effect<void>,
      isFamilyQuiet: () => boolean
    ) =>
      Effect.sync(() => {
        quiet.push(isFamilyQuiet);
        drains.push(drainFamily);
      });

    const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Ref.update(inFlight, (count) => count + 1),
        () => effect,
        () => Ref.update(inFlight, (count) => count - 1)
      );

    const isQuiescent = (activationQuiet: () => boolean) =>
      Ref.getUnsafe(inFlight) === 0 &&
      activationQuiet() &&
      quiet.every((probe) => probe());

    return {
      beforeClose,
      closeIngress,
      counted,
      drain,
      isQuiescent,
      registerFamily,
      watch,
    };
  }
).pipe(Effect.withSpan("Directorate.activationRegistration"));
