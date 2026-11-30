// A lock per key, such as a session id: one fiber at a time runs under each key, and a key's entry is dropped once its
// last holder or waiter leaves, even on interruption.
//
// `keyedLock` lasts as long as whatever made it, so it orders only the fibers of one activation. `processLock` orders
// every activation and module copy of the plugin in the process: its table lives on `globalThis`, like the Claims table,
// and holds only strings, native Promises, and their resolve thunks, never a class instance a module copy made.
import { Effect, Predicate, Semaphore } from "effect";

/** One key's lock: its permit, and how many fibers hold or wait for it. */
const makeEntry = () => ({ permit: Semaphore.makeUnsafe(1), users: 0 });

/** A keyed lock that lasts as long as whatever made it. */
export const keyedLock = Effect.sync(() => {
  const entries = new Map<string, ReturnType<typeof makeEntry>>();

  /** Runs body while holding key's permit. */
  const withPermit = <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = entries.get(key) ?? makeEntry();

        entry.users += 1;
        entries.set(key, entry);

        return entry;
      }),
      ({ permit }) => permit.withPermit(body),
      (entry) =>
        Effect.sync(() => {
          entry.users -= 1;

          if (entry.users === 0) {
            entries.delete(key);
          }
        })
    );

  /** How many keys are held or waited for now. */
  const size = Effect.sync(() => entries.size);

  return { size, withPermit };
});

const PERMITS = Symbol.for("@rc312/opencode-directorate/permits@1");

/** The table's layout version, beside the `@1` in its symbol: a copy reads only a table it understands. */
const LAYOUT = 1;

/**
 * The process-wide table: each key's tail, the Promise the next fiber to queue on it waits for, and how many fibers hold
 * or wait for it. A fiber in line holds the key once the tail before it settles, and its own tail settles once it
 * leaves (done, failed, or interrupted, even while still waiting, so the one behind it waits for the one ahead of it
 * instead). A key's entries go once no fiber holds or waits for it.
 */
const freshTable = () => ({
  layout: LAYOUT,
  tails: new Map<string, Promise<void>>(),
  users: new Map<string, number>(),
});

type Table = ReturnType<typeof freshTable>;

const isTable = (u: unknown): u is Table =>
  Predicate.hasProperty(u, "layout") && u.layout === LAYOUT;

/** The process's table, installed by the first copy that asks: fixed on `globalThis`, never replaced. */
const shared = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, PERMITS)?.value;

  if (isTable(found)) {
    return found;
  }

  const table = freshTable();
  Object.defineProperty(globalThis, PERMITS, { value: table });

  return table;
};

/**
 * A keyed lock shared by every activation and module copy in the process, for keys of `family` (such as `settings`):
 * two activations that build one with the same family share each key's permit, FIFO.
 */
export const processLock = (family: string) =>
  Effect.sync(() => {
    const table = shared();
    const prefix = `${family}:`;

    /** Runs body while holding key's permit, process-wide. */
    const withPermit = <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const at = `${prefix}${key}`;
          const ahead = table.tails.get(at) ?? Promise.resolve();
          const left = Promise.withResolvers<true>();

          // Whoever queues next waits for this fiber to leave, and for the one ahead of it.
          const tail = (async () => {
            await ahead;
            await left.promise;
          })();

          table.tails.set(at, tail);
          table.users.set(at, (table.users.get(at) ?? 0) + 1);

          return { ahead, at, leave: () => left.resolve(true) };
        }),
        ({ ahead }) => Effect.promise(() => ahead).pipe(Effect.andThen(body)),
        ({ at, leave }) =>
          Effect.sync(() => {
            leave();

            const users = (table.users.get(at) ?? 1) - 1;

            if (users === 0) {
              table.users.delete(at);
              table.tails.delete(at);
            } else {
              table.users.set(at, users);
            }
          })
      );

    /** How many of this family's keys are held or waited for now. */
    const size = Effect.sync(
      () => [...table.users.keys()].filter((at) => at.startsWith(prefix)).length
    );

    return { size, withPermit };
  });
