import { Effect, Semaphore } from "effect";

const makeEntry = () => ({ permit: Semaphore.makeUnsafe(1), users: 0 });

export type PermitEntry = ReturnType<typeof makeEntry>;

export const keyedLockOver = (table: Map<string, PermitEntry>, prefix = "") => {
  const withPermit = <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const at = `${prefix}${key}`;
        const entry = table.get(at) ?? makeEntry();

        entry.users += 1;
        table.set(at, entry);

        return { at, entry };
      }),
      ({ entry }) => entry.permit.withPermit(body),
      ({ at, entry }) =>
        Effect.sync(() => {
          entry.users -= 1;

          if (entry.users === 0 && table.get(at) === entry) {
            table.delete(at);
          }
        })
    );

  const size = Effect.sync(() =>
    prefix === ""
      ? table.size
      : [...table.keys()].filter((at) => at.startsWith(prefix)).length
  );

  return { size, withPermit };
};

const permits = new Map<string, PermitEntry>();

export const permitsTable = () => permits;

export const processLock = (family: string) =>
  Effect.sync(() => {
    const table = permits;

    return keyedLockOver(table, `${family}:`);
  });
