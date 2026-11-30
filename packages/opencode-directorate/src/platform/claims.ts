// Claims: which activation holds the one live writer of each aggregate (a review, a ship, a session binding) in this
// process. OpenCode activates the plugin once per Location and per private instance, and a reload overlaps an old module
// revision with a new one, so activations that share nothing else coordinate through one table on `globalThis`.
//
// The table holds only strings, built-in Maps and Sets of them, and thunks; never a class instance or an Effect value a
// module copy made, because another copy's classes fail its brand checks. Its layout is versioned twice: by the `@1` in
// its symbol and by `layout` inside it. Every operation but `yield` is synchronous on the JS thread, so two activations
// never race for one key.
//
// Asking a holder in another module copy to step down: a claim carries the holder's `yield` thunk, which returns a native
// Promise built with the holder's own runtime. The asking copy calls it and awaits the Promise; no Effect runtime crosses
// between copies. The holder finishes the command in flight, stops its actor, and releases the claim before the Promise
// resolves. The handover is the holder's: it is started once, shared by every asker, and runs to its end however many of
// them stop waiting. Only the holder releases its claim. A thunk that rejects or never settles leaves the claim where it
// is, since its writer may still commit: the asker meets the same holder again and gives up on its own deadline.
import { Context, Effect, Layer, Option, Predicate, Schema } from "effect";

import { asSealId } from "../seal/seal-id.ts";
import type { SealId } from "../seal/seal-id.ts";
import { ActivationIdSchema } from "./activation-id.ts";
import type { ActivationId } from "./activation-id.ts";
import type { SessionId } from "./host-id.ts";

const CLAIMS = Symbol.for("@rc312/opencode-directorate/claims@1");

/** The table's layout version, beside the `@1` in its symbol: a copy reads only a table it understands. */
const LAYOUT = 1;

/** The aggregates a live writer is claimed for. */
export const ClaimFamilySchema = Schema.Literals(["review", "ship", "binding"]);

export type ClaimFamily = typeof ClaimFamilySchema.Type;

/** `<family>:<id>`: the one aggregate a claim covers. Built only by `claimKey` and the per-family constructors. */
export const ClaimKeySchema = Schema.String.check(
  Schema.isPattern(/^(?:review|ship|binding):.+$/u)
).pipe(Schema.brand("ClaimKey"));

export type ClaimKey = typeof ClaimKeySchema.Type;

/** The claim key of `family`'s aggregate `id`. */
export const claimKey = (family: ClaimFamily, id: string) =>
  ClaimKeySchema.make(`${family}:${id}`);

const decodeFamily = Schema.decodeUnknownOption(ClaimFamilySchema);

/** The family a claim key (or any `<family>:<id>` text) names, if it names one. */
export const familyOf = (key: string) =>
  decodeFamily(key.slice(0, Math.max(0, key.indexOf(":"))));

/** A review's claim: `review:<sealId>`. */
export const reviewClaim = (seal: SealId) => claimKey("review", seal);

/** A ship's claim: `ship:<sessionId>`. */
export const shipClaim = (session: SessionId) => claimKey("ship", session);

/** A session binding's claim: `binding:<sessionId>`. */
export const bindingClaim = (session: SessionId) =>
  claimKey("binding", session);

/** Asks a claim's holder to step down; resolves once it has (see the module header). */
export type YieldThunk = () => Promise<void>;

/** Who holds a claim: the holder's own token (one per live writer), and the epoch of the activation it belongs to. */
export class ClaimHolder extends Schema.Class<
  ClaimHolder,
  { readonly brand: unique symbol }
>("directorate/ClaimHolder")({
  epoch: ActivationIdSchema,
  holder: Schema.String,
}) {}

/** The claim is the caller's: it was free, or the caller already held it. */
export class Granted extends Schema.TaggedClass<
  Granted,
  { readonly brand: unique symbol }
>()("Granted", {}) {}

/** Another holder has the claim; `yield` asks it to step down. */
export class HeldBy extends Schema.TaggedClass<
  HeldBy,
  { readonly brand: unique symbol }
>()("HeldBy", { epoch: ActivationIdSchema, holder: Schema.String }) {}

/** The caller's activation is closing: it claims nothing new. */
export class Fenced extends Schema.TaggedClass<
  Fenced,
  { readonly brand: unique symbol }
>()("Fenced", { epoch: ActivationIdSchema }) {}

export const ClaimResultSchema = Schema.Union([Granted, HeldBy, Fenced]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type ClaimResult = typeof ClaimResultSchema.Type;

export const isGranted = ClaimResultSchema.isAnyOf(["Granted"]);

/** The process-wide table. A key's holder, epoch, and thunk live in three maps keyed alike. */
const freshTable = () => ({
  /** Claim key → the epoch of its holder's activation. */
  epochs: new Map<ClaimKey, string>(),
  /** Epochs whose activations are closing: they claim nothing new. */
  fenced: new Set<string>(),
  /** Claim key → its holder's token. */
  holders: new Map<ClaimKey, string>(),
  layout: LAYOUT,
  /** Child session → its parent session, as `session.created` named it. */
  parents: new Map<SessionId, SessionId>(),
  /** Session → the seal it works on, a hint: the persisted seal stays the authority. */
  seals: new Map<SessionId, SealId>(),
  /** Claim key → the handover in flight, so concurrent askers share one; it removes itself as it settles. */
  yielding: new Map<ClaimKey, Promise<void>>(),
  /** Claim key → its holder's yield thunk. */
  yields: new Map<ClaimKey, YieldThunk>(),
});

type Table = ReturnType<typeof freshTable>;

/** A table some copy of this module installed: its layout version says the rest. */
const isTable = (u: unknown): u is Table =>
  Predicate.hasProperty(u, "layout") && u.layout === LAYOUT;

/** How many session hints of each kind the table keeps: the oldest goes first, as a hint may. */
const HINTS_KEPT = 4096;

/** Sets `key` to `value` in `hints` as the newest entry, dropping the oldest past HINTS_KEPT. */
const hint = <K, V>(hints: Map<K, V>, key: K, value: V) => {
  hints.delete(key);
  hints.set(key, value);

  for (const oldest of hints.keys()) {
    if (hints.size <= HINTS_KEPT) {
      break;
    }

    hints.delete(oldest);
  }
};

/** The process's table, installed by the first copy that asks: fixed on `globalThis`, never replaced. */
const shared = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, CLAIMS)?.value;

  if (isTable(found)) {
    return found;
  }

  const table = freshTable();
  Object.defineProperty(globalThis, CLAIMS, { value: table });

  return table;
};

/** Calls a holder's thunk, then `settled`: once the holder stepped down, or failed to. Never rejects. */
const handOver = async (thunk: YieldThunk | undefined, settled: () => void) => {
  try {
    await thunk?.();
  } catch {
    // The holder did not step down cleanly: its claim stays, and so does the asker's wait for it to go.
  } finally {
    settled();
  }
};

// ---------- the change bulletin ----------
// A key's holder announces each change it committed (and each phase move an observer cares about); an observer in any
// activation or module copy subscribes to the key and reads the committed record again when it hears one, instead of
// looking at the store on a timer. Listeners are plain thunks on their own `globalThis` table (keyed by the claim key's
// string), so a listener a copy registered runs when another copy announces; one that throws is skipped, never the
// announcer's failure.

const BULLETIN = Symbol.for("@rc312/opencode-directorate/bulletin@1");

/** Claim key → the listeners subscribed to its changes. */
const bulletins = (): Map<string, Set<() => void>> => {
  const found: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    BULLETIN
  )?.value;

  if (found instanceof Map) {
    return found;
  }

  const made = new Map<string, Set<() => void>>();
  Object.defineProperty(globalThis, BULLETIN, { value: made });

  return made;
};

/** The change bulletin: `announce` a committed change to `key`, and `subscribe` to hear them. */
const changeBulletin = {
  /** Tells every listener of `key` that its committed record changed; a listener that throws is skipped. */
  announce: (key: ClaimKey) =>
    Effect.sync(() => {
      for (const listener of bulletins().get(key) ?? []) {
        try {
          listener();
        } catch {
          // A listener's failure is its own: the announcer and the other listeners go on.
        }
      }
    }),
  /** Calls `listener` on every change announced for `key` from now on; the thunk it returns unsubscribes it. */
  subscribe: (key: ClaimKey, listener: () => void) => {
    // Each subscription is its own entry, so one listener subscribed twice is unsubscribed once per thunk.
    const entry = () => listener();

    return Effect.sync(() => {
      const table = bulletins();
      const listeners = table.get(key) ?? new Set<() => void>();

      listeners.add(entry);
      table.set(key, listeners);

      return () => {
        listeners.delete(entry);

        if (listeners.size === 0 && table.get(key) === listeners) {
          table.delete(key);
        }
      };
    });
  },
};

// ---------- what a writer left owed ----------
// A writer that stops with work it never applied (a write a hook or the tap queued, which the drain or a handover cut
// off) leaves the aggregate owed a reconciliation, and the next writer of it in the process, in any activation or module
// copy, takes the mark as it comes up and reconciles at once. The subagent calls a Liaison launched are hinted here too,
// so a hook finds the review a call was made for without bringing any review up. Plain strings only, on a table of
// their own, so the claims table's layout is unchanged.

const OWED = Symbol.for("@rc312/opencode-directorate/owed@1");

const freshOwed = () => ({
  /** Subagent call → the seal it was launched for, a hint until the call returns. */
  launches: new Map<string, SealId>(),
  layout: 1,
  /** Claim key → what its last writer handed its next one, encoded as text by the family that reads it. */
  left: new Map<string, string>(),
  /** Claim keys whose next writer reconciles as it comes up. */
  reconcile: new Set<string>(),
});

type Owed = ReturnType<typeof freshOwed>;

const isOwed = (u: unknown): u is Owed =>
  Predicate.hasProperty(u, "layout") && u.layout === 1;

/** The process's owed table, installed by the first copy that asks: fixed on `globalThis`, never replaced. */
const owedTable = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, OWED)?.value;

  if (isOwed(found)) {
    return found;
  }

  const made = freshOwed();
  Object.defineProperty(globalThis, OWED, { value: made });

  return made;
};

/** What a stopped writer owes its aggregate, and the launches in flight: see above. */
const owedOver = (owed: Owed) => ({
  /** Records that subagent call `call` was launched for `seal`; the oldest hints go past a few thousand. */
  hintLaunch: (call: string, seal: SealId) =>
    Effect.sync(() => {
      hint(owed.launches, call, seal);
    }),
  /** Leaves `text` for `key`'s next writer in the process, replacing what was left before. */
  leave: (key: ClaimKey, text: string) =>
    Effect.sync(() => {
      hint(owed.left, key, text);
    }),
  /** Marks `key` owed a reconciliation: its next writer in the process reconciles as it comes up. */
  oweReconcile: (key: ClaimKey) =>
    Effect.sync(() => {
      owed.reconcile.add(key);

      for (const oldest of owed.reconcile) {
        if (owed.reconcile.size <= HINTS_KEPT) {
          break;
        }

        owed.reconcile.delete(oldest);
      }
    }),
  /** The seal subagent call `call` was launched for, if a hint still says so; the hint goes with the answer. */
  takeLaunchHint: (call: string) =>
    Effect.sync(() => {
      const seal = owed.launches.get(call);
      owed.launches.delete(call);

      return seal;
    }),
  /** What `key`'s last writer left for the writer coming up, taking it. */
  takeLeft: (key: ClaimKey) =>
    Effect.sync(() => {
      const text = owed.left.get(key);
      owed.left.delete(key);

      return text;
    }),
  /** Whether `key` is owed a reconciliation, taking the mark: the writer coming up reconciles it. */
  takeReconcile: (key: ClaimKey) =>
    Effect.sync(() => owed.reconcile.delete(key)),
});

/** The claims API over `table`. */
const claimsOver = (table: Table) => {
  /**
   * Drops the claim if `holder` still has it, and the handover asked of it: that holder has stopped, so a later holder of
   * the key is asked through its own thunk, never told to wait on a handover that may never settle.
   */
  const releaseUnsafe = (key: ClaimKey, holder: string) => {
    if (table.holders.get(key) !== holder) {
      return false;
    }

    table.holders.delete(key);
    table.epochs.delete(key);
    table.yields.delete(key);
    table.yielding.delete(key);

    return true;
  };

  const holderOfUnsafe = (key: ClaimKey) => {
    const holder = table.holders.get(key);

    return holder === undefined
      ? undefined
      : ClaimHolder.make({
          epoch: ActivationIdSchema.make(table.epochs.get(key) ?? ""),
          holder,
        });
  };

  /** The ids `family` has claims on, by their claim keys' prefix. */
  const claimedUnsafe = (family: ClaimFamily) => {
    const prefix = `${family}:`;

    return [...table.holders.keys()].flatMap((key) =>
      key.startsWith(prefix) ? [key.slice(prefix.length)] : []
    );
  };

  return {
    /**
     * Claims `key` for `holder` of the activation `epoch`, registering `yieldFn` for whoever asks it to step down later.
     * Granted when the key was free or `holder` already had it (its thunk is replaced); held by another holder
     * otherwise; fenced once `epoch` is closing.
     */
    claim: (
      key: ClaimKey,
      holder: string,
      epoch: ActivationId,
      yieldFn: YieldThunk
    ) =>
      Effect.sync(() => {
        if (table.fenced.has(epoch)) {
          return Fenced.make({ epoch });
        }

        const current = table.holders.get(key);

        if (current !== undefined && current !== holder) {
          return HeldBy.make({
            epoch: ActivationIdSchema.make(table.epochs.get(key) ?? ""),
            holder: current,
          });
        }

        table.holders.set(key, holder);
        table.epochs.set(key, epoch);
        table.yields.set(key, yieldFn);

        return Granted.make({});
      }),
    /** The ids of `family`'s aggregates that have a live writer now: seal ids for reviews, session ids otherwise. */
    claimed: (family: ClaimFamily) => Effect.sync(() => claimedUnsafe(family)),
    /** The seals whose review has a live writer now, which retention leaves alone. */
    claimedSeals: Effect.sync(
      () =>
        new Set(
          claimedUnsafe("review").flatMap((id) => Option.toArray(asSealId(id)))
        )
    ),
    /** Forgets `child`'s parent: the session was deleted. */
    dropParentHint: (child: SessionId) =>
      Effect.sync(() => {
        table.parents.delete(child);
      }),
    /** Drops the hint that `session` works on `seal`, if it still says so: a newer review's hint is left alone. */
    dropSealHint: (session: SessionId, seal: SealId) =>
      Effect.sync(() => {
        if (table.seals.get(session) === seal) {
          table.seals.delete(session);
        }
      }),
    /** From now on, the activation `epoch` claims nothing new; the claims it holds stay until it releases them. */
    fence: (epoch: ActivationId) =>
      Effect.sync(() => {
        table.fenced.add(epoch);
      }),
    /** Records that `child` was created by `parent`; the oldest hints go past a few thousand. */
    hintParent: (child: SessionId, parent: SessionId) =>
      Effect.sync(() => {
        hint(table.parents, child, parent);
      }),
    /** Records that `session` works on `seal`; the oldest hints go past a few thousand. */
    hintSeal: (session: SessionId, seal: SealId) =>
      Effect.sync(() => {
        hint(table.seals, session, seal);
      }),
    /** Who holds `key`, if anyone. */
    holderOf: (key: ClaimKey) => Effect.sync(() => holderOfUnsafe(key)),
    /** Whether the activation `epoch` is fenced: it claims nothing new, and its Mailroom takes no new command. */
    isFenced: (epoch: ActivationId) =>
      Effect.sync(() => table.fenced.has(epoch)),
    /** The parent `child` was created by, if a hint recorded it. */
    parentHint: (child: SessionId) =>
      Effect.sync(() => table.parents.get(child)),
    /** Records that `session` works on `seal` unless a hint already names its review: a rebuilt hint never replaces one. */
    rehintSeal: (session: SessionId, seal: SealId) =>
      Effect.sync(() => {
        if (!table.seals.has(session)) {
          hint(table.seals, session, seal);
        }
      }),
    /** Drops `key` if `holder` still has it: true when it did. A later holder's claim is left alone. */
    release: (key: ClaimKey, holder: string) =>
      Effect.sync(() => releaseUnsafe(key, holder)),
    /**
     * Drops every claim the activation `epoch` holds once it has drained, and its fence with them: nothing of it runs any
     * more, and its own Mailroom refuses for good. The keys it released.
     */
    releaseAll: (epoch: ActivationId) =>
      Effect.sync(() => {
        table.fenced.delete(epoch);

        return [...table.epochs].flatMap(([key, of]) => {
          const holder = table.holders.get(key);

          return of === epoch &&
            holder !== undefined &&
            releaseUnsafe(key, holder)
            ? [key]
            : [];
        });
      }),
    /** The seal a hint says `session` works on, if any. */
    sealHint: (session: SessionId) =>
      Effect.sync(() => table.seals.get(session)),
    /** Every session → seal hint now: the seals some session of the process is bound to. */
    sealHints: Effect.sync(() => new Map(table.seals)),
    ...changeBulletin,
    ...owedOver(owedTable()),
    /**
     * Asks `key`'s holder to step down and waits until it has: the holder finishes its command in flight, stops its
     * actor, and releases. The handover is the holder's, shared by concurrent askers: an asker that is interrupted only
     * stops waiting, and the claim stays the holder's until its own step-down releases it. A thunk that fails leaves the
     * claim held. Free keys resolve at once.
     */
    yield: (key: ClaimKey) =>
      Effect.suspend(() => {
        if (!table.holders.has(key)) {
          return Effect.void;
        }

        const pending = table.yielding.get(key);

        if (pending !== undefined) {
          return Effect.promise(() => pending);
        }

        const handover = handOver(table.yields.get(key), () => {
          if (table.yielding.get(key) === handover) {
            table.yielding.delete(key);
          }
        });

        table.yielding.set(key, handover);

        return Effect.promise(() => handover);
      }),
  };
};

export class SessionHints extends Context.Service<
  SessionHints,
  Pick<
    ReturnType<typeof claimsOver>,
    | "dropParentHint"
    | "dropSealHint"
    | "hintParent"
    | "hintSeal"
    | "parentHint"
    | "rehintSeal"
    | "sealHint"
    | "sealHints"
  >
>()("directorate/SessionHints") {}

export class WriterCarryover extends Context.Service<
  WriterCarryover,
  ReturnType<typeof owedOver>
>()("directorate/WriterCarryover") {}

/** The process-wide claims table, shared by every activation and module copy of the plugin in this process. */
export class Claims extends Context.Service<
  Claims,
  ReturnType<typeof claimsOver>
>()("directorate/Claims") {
  static readonly layer = Layer.effectContext(
    Effect.sync(() => {
      const claims = claimsOver(shared());

      return Context.make(Claims, claims).pipe(
        Context.add(SessionHints, claims),
        Context.add(WriterCarryover, claims)
      );
    })
  );
}
