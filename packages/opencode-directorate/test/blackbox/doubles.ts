import { Effect, Schema } from "effect";

/** Where the fake host can hold a read or a write until a test or a script lets it go. */
export type HeldOperation =
  | { readonly kind: "sessionGet"; readonly sessionID: string }
  | { readonly kind: "sessionHistory"; readonly sessionID: string }
  | { readonly kind: "instructionRead"; readonly sessionID: string }
  | { readonly kind: "storageRead"; readonly key: string }
  | {
      readonly kind: "storageWrite";
      readonly key: string;
      readonly value: Schema.Json;
    }
  | { readonly kind: "storageRemove"; readonly key: string };

export type Hold = (point: HeldOperation) => Effect.Effect<void>;

export const SessionNotFound = Schema.TaggedStruct("Session.NotFoundError", {
  sessionID: Schema.String,
});

export interface SessionReadOptions {
  /**
   * Where the host holds a session read: before it reads, so the read returns what the host holds once let go (the
   * default), or after it reads, so the read returns what the host held before the hold (the Dispatch property's
   * barrier between a sweep's read and its write).
   */
  readonly holdAt?: "beforeRead" | "afterRead";
}

/**
 * `session.get`: the record `read` finds, or the host's not-found error, which no hold delays after a read. Each host
 * keeps its own session records and projects them itself.
 */
export const sessionGet =
  <Info>(
    hold: Hold,
    read: (sessionID: string) => Info | undefined,
    { holdAt = "beforeRead" }: SessionReadOptions = {}
  ) =>
  ({ sessionID }: { sessionID: string }) => {
    const held = hold({ kind: "sessionGet", sessionID });

    const found = Effect.suspend(() => {
      const info = read(sessionID);

      return info === undefined
        ? Effect.fail(SessionNotFound.make({ sessionID }))
        : Effect.succeed(info);
    });

    return holdAt === "beforeRead"
      ? held.pipe(Effect.andThen(found))
      : found.pipe(Effect.tap(() => held));
  };

/** `session.context`: the session's history as `read` projects it. Each host keeps its own history. */
export const sessionContext =
  <A>(
    hold: Hold,
    read: (sessionID: string) => A,
    { holdAt = "beforeRead" }: SessionReadOptions = {}
  ) =>
  ({ sessionID }: { sessionID: string }) => {
    const held = hold({ kind: "sessionHistory", sessionID });
    const history = Effect.sync(() => read(sessionID));

    return holdAt === "beforeRead"
      ? held.pipe(Effect.andThen(history))
      : history.pipe(Effect.tap(() => held));
  };

/**
 * The millisecond the host stamps an execution's end with, as OpenCode projects it: `at`, or past the previous end, even
 * within one millisecond.
 */
export const idleAfter = (previous: number | undefined, at: number) =>
  previous === undefined ? at : Math.max(at, previous + 1);

/** `session.wait`: returns at once unless the session is executing, and then blocks until its caller gives up. */
export const sessionWait = (
  executing: (sessionID: string) => boolean,
  {
    waiting,
  }: {
    /** Runs as a wait blocks, so a host whose caller times out on a virtual clock can move the clock on. */
    readonly waiting?: (sessionID: string) => Effect.Effect<void>;
  } = {}
) => {
  let blocked = 0;

  return {
    /** How many waits are blocked on an executing session now. */
    blocked: () => blocked,
    wait: ({ sessionID }: { sessionID: string }) =>
      Effect.suspend(() => {
        if (!executing(sessionID)) {
          return Effect.void;
        }

        blocked += 1;

        const blocking = waiting
          ? waiting(sessionID).pipe(Effect.andThen(Effect.never))
          : Effect.never;

        return blocking.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              blocked -= 1;
            })
          )
        );
      }),
  };
};

/** Each session's instruction entries, by key. */
export type Instructions = Map<string, Map<string, string>>;

/** `session.instructions.entry`, over the host's instruction entries. */
export const instructionEntries = (
  instructions: Instructions,
  hold: Hold,
  {
    listed,
    refuse,
    removed,
    written,
  }: {
    /** Observes what a read returned. */
    readonly listed?: (
      sessionID: string,
      entries: readonly { key: string; value: string }[]
    ) => void;
    /** An error the host answers a write with instead of writing, decided as the write is asked for. */
    readonly refuse?: (sessionID: string, key: string) => Error | undefined;
    readonly removed?: (sessionID: string, key: string) => void;
    readonly written?: (sessionID: string, key: string, value: string) => void;
  } = {}
) => ({
  list: ({ sessionID }: { sessionID: string }) =>
    hold({ kind: "instructionRead", sessionID }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const instructionsItems = instructions.get(sessionID) ?? [];

          const entries = [...instructionsItems].map(([key, value]) => ({
            key,
            value,
          }));

          listed?.(sessionID, entries);

          return entries;
        })
      )
    ),
  put: ({
    sessionID,
    key,
    value,
  }: {
    key: string;
    sessionID: string;
    value: string;
  }) => {
    const refused = refuse?.(sessionID, key);

    return refused === undefined
      ? Effect.sync(() => {
          const entries =
            instructions.get(sessionID) ?? new Map<string, string>();

          instructions.set(sessionID, entries);
          entries.set(key, value);
          written?.(sessionID, key, value);
        })
      : Effect.fail(refused);
  },
  remove: ({ sessionID, key }: { key: string; sessionID: string }) =>
    Effect.sync(() => {
      instructions.get(sessionID)?.delete(key);
      removed?.(sessionID, key);
    }),
});

/** Plugin storage, which OpenCode keeps across reloads and shares across Locations. */
export type Storage = Map<string, Schema.Json>;

/**
 * `storage`, over the host's plugin storage. Values go in and come out as copies. Scans list a prefix's keys in sorted
 * pages, defaulting to 100 entries per page as OpenCode does.
 */
export const storageDouble = (
  storage: Storage,
  hold: Hold,
  {
    read,
    refuse,
    removed,
    scanned,
    written,
  }: {
    readonly scan: "sorted";
    /** Observes each read. */
    readonly read?: (key: string, value: Schema.Json | undefined) => void;
    /** A defect the host dies with instead of writing, decided once the write is let go. */
    readonly refuse?: (
      key: string,
      value: Schema.Json,
      before: Schema.Json | undefined
    ) => Error | undefined;
    readonly written?: (
      key: string,
      value: Schema.Json,
      before: Schema.Json | undefined
    ) => void;
    readonly removed?: (key: string, before: Schema.Json | undefined) => void;
    readonly scanned?: (
      prefix: string,
      page: {
        after: string | undefined;
        entries: { key: string; value: Schema.Json | undefined }[];
        next: string | undefined;
      }
    ) => void;
  }
) => {
  const page = ({
    prefix,
    after,
    limit = 100,
  }: {
    prefix: string;
    after?: string;
    limit?: number;
  }) => {
    const matches = [...storage.keys()]
      .toSorted()
      .filter(
        (key) => key.startsWith(prefix) && (after === undefined || key > after)
      );

    const entries = matches.slice(0, limit).map((key) => ({
      key,
      value: structuredClone(storage.get(key)),
    }));

    const next =
      entries.length < matches.length ? entries.at(-1)?.key : undefined;

    scanned?.(prefix, { after, entries, next });

    return { entries, next };
  };

  return {
    get: (key: string) =>
      hold({ key, kind: "storageRead" }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const value = structuredClone(storage.get(key));
            read?.(key, value);

            return value;
          })
        )
      ),
    remove: (key: string) =>
      hold({ key, kind: "storageRemove" }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const before = storage.get(key);
            storage.delete(key);
            removed?.(key, before);
          })
        )
      ),
    scan: (input: { prefix: string; after?: string; limit?: number }) =>
      Effect.sync(() => page(input)),
    set: (key: string, value: Schema.Json) =>
      hold({ key, kind: "storageWrite", value }).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const before = storage.get(key);
            const refused = refuse?.(key, value, before);

            if (refused !== undefined) {
              return Effect.sync(() => {
                throw refused;
              });
            }

            storage.set(key, structuredClone(value));
            written?.(key, value, before);

            return Effect.void;
          })
        )
      ),
  };
};

/** The sessions a seeding host created, in order, and the ones it removed. */
export const seedingRecords = () => ({
  created: new Array<{
    agent?: string;
    id: string;
    parentID?: string;
    title?: string;
  }>(),
  removed: new Array<string>(),
});

export type SeedingRecords = ReturnType<typeof seedingRecords>;

/**
 * `session.create` and `session.remove` of a host that can seed sessions: each created session is named
 * `<prefix><n>` and recorded in `records` before `onCreate` sees it; each removal is recorded.
 */
export const seedingSessions = (
  records: SeedingRecords,
  prefix: string,
  onCreate: (
    created: SeedingRecords["created"][number]
  ) => Effect.Effect<void> = () => Effect.void
) => ({
  create: (input: { agent?: string; parentID?: string; title?: string }) =>
    Effect.suspend(() => {
      const created = {
        ...input,
        id: `${prefix}${records.created.length + 1}`,
      };

      records.created.push(created);

      return onCreate(created).pipe(
        Effect.as({ id: created.id, parentID: input.parentID })
      );
    }),
  remove: ({ sessionID }: { sessionID: string }) =>
    Effect.sync(() => {
      records.removed.push(sessionID);
    }),
});
