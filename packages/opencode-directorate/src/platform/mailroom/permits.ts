import { Effect, Predicate } from "effect";

const PERMITS = Symbol.for("@rc312/opencode-directorate/permits@1");

const LAYOUT = 1;

const freshPermits = () => ({
  layout: LAYOUT,
  tails: new Map<string, Promise<void>>(),
  users: new Map<string, number>(),
});

type Permits = ReturnType<typeof freshPermits>;

const isTable = (u: unknown): u is Permits =>
  Predicate.hasProperty(u, "layout") && u.layout === LAYOUT;

const shared = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, PERMITS)?.value;

  if (isTable(found)) {
    return found;
  }

  const permits = freshPermits();
  Object.defineProperty(globalThis, PERMITS, { value: permits });

  return permits;
};

export const processLock = (family: string) =>
  Effect.sync(() => {
    const permits = shared();
    const prefix = `${family}:`;

    const withPermit = <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const at = `${prefix}${key}`;
          const ahead = permits.tails.get(at) ?? Promise.resolve();
          const left = Promise.withResolvers<true>();

          const tail = (async () => {
            await ahead;
            await left.promise;
          })();

          permits.tails.set(at, tail);
          permits.users.set(at, (permits.users.get(at) ?? 0) + 1);

          return { ahead, at, leave: () => left.resolve(true) };
        }),
        ({ ahead }) => Effect.promise(() => ahead).pipe(Effect.andThen(body)),
        ({ at, leave }) =>
          Effect.sync(() => {
            leave();

            const users = (permits.users.get(at) ?? 1) - 1;

            if (users === 0) {
              permits.users.delete(at);
              permits.tails.delete(at);
            } else {
              permits.users.set(at, users);
            }
          })
      );

    const size = Effect.sync(
      () =>
        [...permits.users.keys()].filter((at) => at.startsWith(prefix)).length
    );

    return { size, withPermit };
  });
