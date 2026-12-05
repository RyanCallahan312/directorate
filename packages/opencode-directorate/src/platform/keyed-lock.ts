import { Effect, Semaphore } from "effect";

const makeEntry = () => ({ permit: Semaphore.makeUnsafe(1), users: 0 });

const localLock = Effect.sync(() => {
  const keyedLock = new Map<string, ReturnType<typeof makeEntry>>();

  const withPermit = <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = keyedLock.get(key) ?? makeEntry();

        entry.users += 1;
        keyedLock.set(key, entry);

        return entry;
      }),
      ({ permit }) => permit.withPermit(body),
      (entry) =>
        Effect.sync(() => {
          entry.users -= 1;

          if (entry.users === 0) {
            keyedLock.delete(key);
          }
        })
    );

  const size = Effect.sync(() => keyedLock.size);

  return { size, withPermit };
});

export { localLock as keyedLock };

export { processLock } from "#platform/mailroom/permits.ts";
