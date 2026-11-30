import { Effect } from "effect";

export const activationRegistration = () => {
  const drains: Effect.Effect<void>[] = [];
  const quiet: (() => boolean)[] = [];
  const closers: Effect.Effect<void>[] = [];
  let inFlight = 0;

  const drain = Effect.suspend(() =>
    Effect.all(drains, { concurrency: "unbounded", discard: true })
  );

  const closeIngress = () =>
    Effect.all(closers, { concurrency: "unbounded", discard: true });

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
  ) => {
    quiet.push(isFamilyQuiet);
    drains.push(drainFamily);
  };

  const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        inFlight += 1;
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          inFlight -= 1;
        })
    );

  const isQuiescent = (activationQuiet: () => boolean) =>
    inFlight === 0 && activationQuiet() && quiet.every((probe) => probe());

  return {
    beforeClose,
    closeIngress,
    counted,
    drain,
    isQuiescent,
    registerFamily,
    watch,
  };
};
