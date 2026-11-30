// The single-server lease: at most one live OpenCode server process writes a state root. Every activation in a process
// shares one holding per root, so a second server process is refused (and stays on standby) instead of writing alongside.
//
// Mechanism: a `server.lease` file in each covered root, placed whole by hard-linking a fully written temporary sibling
// (a link fails when the lease exists, so exactly one placer wins), kept fresh by its holder's heartbeat (the file's mtime,
// every 15 s), and reclaimed when its holder is provably dead on this host or 90 s without a heartbeat.
//
// Why not an OS-owned lock (flock/fcntl/LockFileEx), the preferred mechanism: neither runtime offers one everywhere
// without a native addon, and the package ships TypeScript source with no build step. `node:fs` has no flock, and Node
// has no built-in FFI (`node:ffi` does not exist in Node 24). Bun can reach flock and LockFileEx through `bun:ffi`, but a
// Node process would not see that lock. Opening with O_EXLOCK|O_NONBLOCK (0x20|0x4) does take a kernel flock under both
// runtimes, but only on macOS and the BSDs: Linux has no O_EXLOCK. A hybrid would need Node on Linux to honor the lock,
// which it cannot, so every process keeps to this file. The trade-off: a crashed holder is reclaimed at once only when its
// pid is gone on this host (otherwise after 90 s), and a holder stopped for more than 90 s loses the lease.
//
// Coverage: the lease covers the resolved StateRoot and, when DIRECTORATE_STATE_DIR moves it elsewhere, the default root
// as well (XDG_STATE_HOME/opencode-directorate or ~/.local/state/opencode-directorate, when resolvable), because servers
// with different state roots still share OpenCode's plugin storage and the user's settings. Roots are taken default root
// first, so of two contending servers whichever wins the default root wins.
import { hostname } from "node:os";

import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  FileSystem,
  Function,
  Layer,
  Option,
  Path,
  Predicate,
  Random,
  Result,
  Schema,
  Scope,
} from "effect";

import { ignore } from "../platform/error.ts";
import { ProcessIdentity, ServerElsewhere } from "../platform/platform.ts";
import { currentEpochMillis, EpochMillis } from "../platform/stored.ts";
import { defaultStateRoot, StateRoot } from "./state-root.ts";

/** The lease file inside each covered root. */
export const LEASE_FILE = "server.lease";

/** How often a holder refreshes its lease. */
export const HEARTBEAT_MS = 15_000;

/** A lease without a heartbeat for this long is orphaned: six missed heartbeats. */
export const STALE_MS = 90_000;

/** Placements tried before giving up when reclaimers race. */
const PLACE_ATTEMPTS = 3;

/** This process holds the lease; `token` identifies the grant to `ServerLease.lost`. */
export class Granted extends Schema.TaggedClass<
  Granted,
  { readonly brand: unique symbol }
>()("Granted", { token: Schema.String }) {}

/** A live holder in another process (`host` when it is another machine sharing the root): the lease was refused. */
export class HeldElsewhere extends Schema.TaggedClass<
  HeldElsewhere,
  { readonly brand: unique symbol }
>()("HeldElsewhere", {
  host: Schema.optionalKey(Schema.String),
  pid: Schema.Finite,
}) {
  /** The error tools and commands return while this server is on standby. */
  get error() {
    return this.host === undefined
      ? new ServerElsewhere({ pid: this.pid })
      : new ServerElsewhere({ host: this.host, pid: this.pid });
  }
}

export const LeaseOutcomeSchema = Schema.Union([Granted, HeldElsewhere]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type LeaseOutcome = typeof LeaseOutcomeSchema.Type;

/** The lease file's holder record; the heartbeat is the file's mtime, so the record never changes once placed. */
const StoredLease = Schema.fromJsonString(
  Schema.Struct({
    acquiredAt: EpochMillis,
    host: Schema.String,
    pid: Schema.Finite,
    token: Schema.String,
  })
);

const decodeLease = Schema.decodeUnknownOption(StoredLease);
const encodeLease = Schema.encodeSync(StoredLease);

/** Whether the lease text names the holding `token`. */
const isHeldBy = (text: string, token: string) =>
  Option.exists(decodeLease(text), (lease) => lease.token === token);

/** Placing the lease raced reclaimers every time it tried: what the last link failed with. */
class LeaseContended extends Schema.TaggedError<
  LeaseContended,
  { readonly brand: unique symbol }
>()("LeaseContended", { message: Schema.String }) {}

/** The lease could not be placed at all (the root is unwritable, say): what failed. */
export class LeaseUnplaced extends Schema.TaggedError<
  LeaseUnplaced,
  { readonly brand: unique symbol }
>()("LeaseUnplaced", { message: Schema.String }) {}

/** This process placed the lease. */
class Placed extends Schema.TaggedClass<
  Placed,
  { readonly brand: unique symbol }
>()("Placed", {}) {}

/** What placing the lease found: this process holds it now, a live holder keeps it, or it could not be placed. */
const PlacementSchema = Schema.Union([
  Placed,
  HeldElsewhere,
  LeaseUnplaced,
]).pipe(Schema.toTaggedUnion("_tag"));

/** What the holding machine's effects reach: the lease file's steps, and the holding's listeners for its loss. */
const leaseDesk = (
  beat: (root: string, token: string) => Effect.Effect<boolean>,
  lose: Effect.Effect<void>,
  place: (
    root: string,
    token: string
  ) => Effect.Effect<typeof PlacementSchema.Type>,
  vacate: (root: string, token: string) => Effect.Effect<void>
) => ({ beat, lose, place, vacate });

class LeaseDesk extends Context.Service<
  LeaseDesk,
  ReturnType<typeof leaseDesk>
>()("directorate/LeaseDesk") {}

/** Whether a holding machine's snapshot says it still runs: not refused, failed, lost, or released. */
const isRunning = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

/** One root's lease, as the holding machine names it: the root, and the token this process holds it with. */
const LeaseInputSchema = Schema.Struct({
  root: Schema.String,
  token: Schema.String,
});

const placeLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseDesk.use((desk) => desk.place(input.root, input.token)),
  schemas: { input: LeaseInputSchema },
});

/** One heartbeat: the lease's mtime refreshed if it is still this holding's, and whether it is. */
const beatLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseDesk.use((desk) => desk.beat(input.root, input.token)),
  schemas: { input: LeaseInputSchema },
});

const vacateLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseDesk.use((desk) => desk.vacate(input.root, input.token)),
  schemas: { input: LeaseInputSchema },
});

/**
 * One process's holding of one root's lease: placed whole, then held, a heartbeat refreshing it HEARTBEAT_MS after each
 * one (a delay on the Effect Clock), until its last user releases it, which vacates the file, or a heartbeat finds it
 * gone or another holder's (`lost`). A live holder elsewhere refuses it (`refused`); a root it cannot write at all fails
 * it (`failed`). A release asked while it is placing waits in context for placing to end; one asked while it beats
 * stops the beat and vacates.
 *
 *   placing ──placed──▶ holding ──after 15 s──▶ beating ──still ours──▶ holding
 *      │                   │ RELEASE              │ RELEASE ──▶ releasing ──▶ released
 *      │ held elsewhere /  ▼                      │ gone or another's
 *      ▼ unwritable     releasing ──▶ released    ▼
 *   refused | failed                            lost
 */
export const holdingMachine = setupEffect({
  actions: { lose: () => LeaseDesk.use((desk) => desk.lose) },
  actors: { beat: beatLogic, place: placeLogic, vacate: vacateLogic },
  delays: { heartbeat: () => HEARTBEAT_MS },
  schemas: {
    actions: { lose: { params: Schema.Struct({}) } },
    context: Schema.Struct({
      ...LeaseInputSchema.fields,
      /** Why it could not be placed. */
      failure: Schema.UndefinedOr(Schema.String),
      /** The live holder that refused it. */
      refusal: Schema.UndefinedOr(HeldElsewhere),
      /** Its last user released it while a step was in flight: it is vacated once that step ends. */
      release: Schema.Boolean,
    }),
    events: { RELEASE: Schema.Struct({}) },
    input: LeaseInputSchema,
  },
}).createMachine({
  context: ({ input }) => ({
    failure: undefined,
    refusal: undefined,
    release: false,
    root: input.root,
    token: input.token,
  }),
  id: "holding",
  initial: "placing",
  states: {
    // A heartbeat: one that finds the lease still this holding's (or cannot tell) holds it HEARTBEAT_MS more.
    beating: {
      invoke: {
        input: ({ context }) => ({ root: context.root, token: context.token }),
        onDone: ({ event }) =>
          event.output ? { target: "holding" } : { target: "lost" },
        onError: { target: "holding" },
        src: "beat",
      },
      on: { RELEASE: { target: "releasing" } },
    },
    failed: { type: "final" },
    holding: {
      after: { heartbeat: { target: "beating" } },
      on: { RELEASE: { target: "releasing" } },
    },
    lost: {
      entry: ({ actions, self }, enq) => {
        enq(actions.lose, { self });
      },
      type: "final",
    },
    placing: {
      invoke: {
        input: ({ context }) => ({ root: context.root, token: context.token }),
        onDone: ({ context, event }) =>
          PlacementSchema.match(event.output, {
            HeldElsewhere: (refusal) => ({
              context: { ...context, refusal },
              target: "refused",
            }),
            LeaseUnplaced: ({ message }) => ({
              context: { ...context, failure: message },
              target: "failed",
            }),
            Placed: () => ({
              target: context.release ? "releasing" : "holding",
            }),
          }),
        onError: ({ context }) => ({
          context: { ...context, failure: "placing the lease died" },
          target: "failed",
        }),
        src: "place",
      },
      on: {
        RELEASE: ({ context }) => ({ context: { ...context, release: true } }),
      },
    },
    refused: { type: "final" },
    released: { type: "final" },
    releasing: {
      invoke: {
        input: ({ context }) => ({ root: context.root, token: context.token }),
        onDone: { target: "released" },
        onError: { target: "released" },
        src: "vacate",
      },
      on: { RELEASE: {} },
    },
  },
});

type HoldingActor = EffectActor<typeof holdingMachine>;

/**
 * One process's holding of one root's lease as every module copy shares it: plain data and thunks only, because reloads
 * load other copies of this module that must share it. The holding machine runs in the copy that placed the lease, in a
 * scope of the holding's own (no activation's), so it outlives the activation that placed it, and that copy, for as long
 * as any copy still holds it; the thunks reach it there. `forget` removes the holding from the registry.
 *
 * Who still uses it (`count`) and whether its last user let it go (`letGo`) live here, beside the machine, not in its
 * context: `retain` must decide synchronously, in whichever copy calls it, while the machine hears RELEASE only through
 * its mailbox, later. Both are decided in one synchronous step on the JS thread, so no retain can slip in between the
 * last release and the vacate it starts: once let go, `retain` refuses, and its caller waits for `released` and places a
 * holding of its own.
 */
const holdingOf = (
  actor: HoldingActor,
  run: <A>(effect: Effect.Effect<A>) => Promise<A>,
  close: Effect.Effect<void>,
  listeners: (() => void)[],
  forget: () => void
) => {
  let count = 0;
  let letGo = false;

  /** Once placing has ended: whether this process holds the lease since (placed, and neither lost nor let go). */
  const ready = waitFor(actor, (snapshot) => !snapshot.matches("placing")).pipe(
    Effect.map(
      (snapshot) =>
        snapshot.matches("holding") ||
        snapshot.matches("beating") ||
        snapshot.matches("releasing")
    ),
    Effect.orElseSucceed(() => false)
  );

  return {
    /** Calls `listener` once the lease is lost (at once if it already is); returns the unsubscribe. */
    onLost: (listener: () => void) => {
      if (actor.getSnapshot().matches("lost")) {
        listener();

        return Function.constVoid;
      }

      listeners.push(listener);

      return () => {
        const at = listeners.indexOf(listener);

        if (at !== -1) {
          listeners.splice(at, 1);
        }
      };
    },
    /** Resolves once placement settles: whether this process holds the lease. */
    ready: () => run(ready),
    /** Drops one user; the last one lets the holding go (at once), vacates the lease unless it was lost, and closes. */
    release: () => {
      count -= 1;

      if (count > 0) {
        return Promise.resolve();
      }

      letGo = true;
      forget();

      return run(
        Effect.suspend(() =>
          isRunning(actor.getSnapshot())
            ? sendAndAwait(actor, { type: "RELEASE" }).pipe(
                Effect.ignore,
                Effect.andThen(
                  waitFor(actor, (snapshot) => !isRunning(snapshot))
                ),
                Effect.ignore
              )
            : Effect.void
        ).pipe(Effect.andThen(close))
      );
    },
    /** Resolves once the holding no longer runs: released (its lease vacated), lost, refused, or failed. */
    released: () =>
      run(
        waitFor(actor, (snapshot) => !isRunning(snapshot)).pipe(Effect.ignore)
      ),
    /** Counts one more user unless the holding was let go, refused, failed, or lost. */
    retain: () => {
      const snapshot = actor.getSnapshot();

      if (
        letGo ||
        !isRunning(snapshot) ||
        snapshot.matches("releasing") ||
        snapshot.context.release
      ) {
        return false;
      }

      count += 1;

      return true;
    },
    token: () => actor.getSnapshot().context.token,
  };
};

type Holding = ReturnType<typeof holdingOf>;

/** Where every module copy in the process finds the holdings, by `<pid>:<root>`; the version names their shape. */
const SLOT = Symbol.for("@rc312/opencode-directorate/lease@1");

/** Only this module, in some copy, ever fills SLOT. */
const isRegistry = (found: unknown): found is Record<string, Holding> =>
  Predicate.isObject(found);

/** The registry another copy left in `scope`'s SLOT, if any. */
const registryIn = (scope: typeof globalThis) =>
  Predicate.hasProperty(scope, SLOT) && isRegistry(scope[SLOT])
    ? scope[SLOT]
    : undefined;

const registry = () => {
  const found = registryIn(globalThis);

  if (found !== undefined) {
    return found;
  }

  const made: Record<string, Holding> = {};

  Reflect.set(globalThis, SLOT, made);

  return made;
};

const make = Effect.gen(function* make() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const identity = yield* ProcessIdentity;
  const stateRoot = paths.resolve(yield* StateRoot);
  const host = hostname();

  const roots = [
    ...Option.toArray(yield* defaultStateRoot).map((r) => paths.resolve(r)),
    stateRoot,
  ].filter((root, i, all) => all.indexOf(root) === i);

  const keyOf = (root: string) => `${identity.pid}:${root}`;
  const leaseIn = (root: string) => paths.join(root, LEASE_FILE);

  /** The lease file's text and mtime, if it exists. A filesystem without mtimes reads as just refreshed. */
  const read = Effect.fnUntraced(function* read(file: string) {
    const now = yield* Clock.currentTimeMillis;

    return yield* Effect.all({
      info: fs.stat(file),
      text: fs.readFileString(file),
    }).pipe(
      Effect.map(({ info, text }) =>
        Option.some({
          mtime: Option.match(info.mtime, {
            onNone: () => now,
            onSome: (at) => at.getTime(),
          }),
          text,
        })
      ),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone)
    );
  });

  /**
   * The live holder in another process that `text` names, if any. A lease is orphaned when it does not decode (a lease is
   * always placed whole), when its heartbeat is older than STALE_MS, when it names this process (a holding it lost or left
   * behind: a live one would have been shared), or when its pid is gone on this host.
   */
  const liveHolder = Effect.fnUntraced(function* liveHolder(
    text: string,
    mtime: number
  ) {
    const now = yield* Clock.currentTimeMillis;
    const lease = Option.getOrUndefined(decodeLease(text));

    if (lease === undefined || now - mtime > STALE_MS) {
      return Option.none<HeldElsewhere>();
    }

    if (lease.host !== host) {
      return Option.some(
        new HeldElsewhere({ host: lease.host, pid: lease.pid })
      );
    }

    if (lease.pid === identity.pid || !(yield* identity.isAlive(lease.pid))) {
      return Option.none<HeldElsewhere>();
    }

    return Option.some(new HeldElsewhere({ pid: lease.pid }));
  });

  /**
   * Removes the lease `file` if it still reads `judged`: moved aside first, so a lease placed since it was judged is moved
   * back instead of deleted. If yet another was placed meanwhile, the moved lease is lost and its holder's heartbeat finds
   * that out.
   */
  const remove = Effect.fnUntraced(function* remove(
    file: string,
    judged: string
  ) {
    const aside = `${file}.stale-${yield* Random.nextIntBetween(0, 0xff_ff_ff)}`;

    const moved = yield* fs.rename(file, aside).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(false)
      )
    );

    if (!moved) {
      return;
    }

    const text = yield* fs
      .readFileString(aside)
      .pipe(Effect.orElseSucceed(() => ""));

    if (text !== judged) {
      yield* fs
        .link(aside, file)
        .pipe(ignore(`restoring the server lease ${file}`));
    }

    yield* fs
      .remove(aside, { force: true })
      .pipe(ignore(`removing the moved server lease ${aside}`));
  });

  /**
   * Places this process's lease in `root`, or finds the live holder that keeps it. A link that loses to a lease it then
   * finds orphaned removes that lease and links again, PLACE_ATTEMPTS times in all.
   */
  const place = Effect.fnUntraced(function* place(root: string, token: string) {
    const file = leaseIn(root);
    const now = yield* currentEpochMillis;

    yield* fs.makeDirectory(root, { recursive: true });

    const tmp = yield* fs.makeTempFileScoped({
      directory: root,
      prefix: ".server.lease-",
    });

    yield* fs.writeFileString(
      tmp,
      encodeLease({ acquiredAt: now, host, pid: identity.pid, token })
    );
    yield* fs.utimes(tmp, new Date(now), new Date(now));

    const attempt = Effect.gen(function* attempt() {
      const linked = yield* Effect.result(fs.link(tmp, file));

      if (Result.isSuccess(linked)) {
        return Option.none<HeldElsewhere>();
      }

      const found = yield* read(file);

      if (Option.isSome(found)) {
        const holder = yield* liveHolder(found.value.text, found.value.mtime);

        if (Option.isSome(holder)) {
          return holder;
        }

        yield* remove(file, found.value.text);
      }

      return yield* new LeaseContended({ message: String(linked.failure) });
    });

    return yield* attempt.pipe(
      Effect.retry({
        times: PLACE_ATTEMPTS - 1,
        while: Schema.is(LeaseContended),
      })
    );
  }, Effect.scoped);

  /** Refreshes the lease's mtime if it still names `token`; false once it is gone or another holder's. */
  const beat = Effect.fnUntraced(
    function* beat(file: string, token: string) {
      const found = yield* read(file);

      if (Option.isNone(found) || !isHeldBy(found.value.text, token)) {
        return false;
      }

      const now = yield* Clock.currentTimeMillis;

      yield* fs.utimes(file, new Date(now), new Date(now));

      return true;
    },
    // An unreadable or unwritable lease is still ours: if it stays that way, another holder reclaims it and the next
    // heartbeat that reads it finds the lease lost.
    (effect, file) =>
      effect.pipe(
        Effect.tapError((failure) =>
          Effect.logDebug(
            `[directorate] refreshing the server lease ${file}`,
            failure
          )
        ),
        Effect.orElseSucceed(() => true)
      )
  );

  /** Removes this process's lease from `root` if it still names `token`. */
  const vacate = Effect.fnUntraced(function* vacate(
    root: string,
    token: string
  ) {
    const file = leaseIn(root);
    const found = yield* read(file);

    if (Option.isSome(found) && isHeldBy(found.value.text, token)) {
      yield* remove(file, found.value.text);
    }
  });

  /** The holding machine's desk over `root`'s lease file; `lose` tells the holding's listeners it was lost. */
  const deskOf = (listeners: (() => void)[], forget: () => void) =>
    LeaseDesk.of(
      leaseDesk(
        (root, token) => beat(leaseIn(root), token),
        Effect.sync(() => {
          forget();

          for (const listener of listeners.splice(0)) {
            listener();
          }
        }),
        (root, token) =>
          place(root, token).pipe(
            Effect.map(
              Option.match({
                onNone: (): typeof PlacementSchema.Type => Placed.make({}),
                onSome: (holder) => holder,
              })
            ),
            Effect.catchCause((cause) =>
              Effect.succeed(
                new LeaseUnplaced({ message: Cause.pretty(cause) })
              )
            )
          ),
        (root, token) =>
          vacate(root, token).pipe(
            ignore(`releasing the server lease in ${root}`)
          )
      )
    );

  /**
   * A new holding of `root` for this process: its machine starts placing the lease in a scope of the holding's own, and
   * the holding is registered before placement ends, so this process's other activations share it. What placing found.
   */
  const open = Effect.fnUntraced(function* open(root: string) {
    const key = keyOf(root);
    const context = yield* Effect.context<never>();
    const run = Effect.runPromiseWith(context);
    const token = `${identity.pid}-${yield* Clock.currentTimeMillis}-${yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)}`;
    // The holding's own scope: no activation's, so the holding outlives the one that placed it.
    const scope = yield* Scope.make();
    const listeners: (() => void)[] = [];
    /** The holding once made: `forget` removes only that one from the registry. */
    const made = Array.of<Holding>();

    const forget = () => {
      const holdings = registry();
      const current = holdings[key];

      if (current !== undefined && made.includes(current)) {
        Reflect.deleteProperty(holdings, key);
      }
    };

    const actor = yield* createEffectActor(holdingMachine, {
      input: { root, token },
    }).pipe(
      Effect.provideService(LeaseDesk, deskOf(listeners, forget)),
      Effect.provideService(Scope.Scope, scope)
    );

    const holding = holdingOf(
      actor,
      run,
      Scope.close(scope, Exit.void),
      listeners,
      forget
    );

    made.push(holding);
    holding.retain();
    registry()[key] = holding;

    const settled = yield* waitFor(
      actor,
      (snapshot) => !snapshot.matches("placing")
    ).pipe(Effect.orElseSucceed(() => actor.getSnapshot()));

    const { failure, refusal } = settled.context;

    const placed =
      failure === undefined
        ? Effect.succeed(Option.fromNullishOr(refusal))
        : Effect.fail(new LeaseUnplaced({ message: failure }));

    return { holding, placed };
  });

  /** This process's holding of `root`, shared with its other activations, or the holder that refuses it. */
  const take = Effect.fnUntraced(function* take(root: string) {
    const current = registry()[keyOf(root)];

    if (current !== undefined) {
      // A holding its last user let go meanwhile is not joined: its vacate is waited for, then a fresh one is placed.
      const joined = yield* Effect.acquireRelease(
        Effect.sync(() => current.retain()).pipe(
          Effect.flatMap((retained) =>
            retained
              ? Effect.promise(current.ready)
              : Effect.promise(current.released).pipe(Effect.as(false))
          )
        ),
        (retained) => (retained ? Effect.promise(current.release) : Effect.void)
      );

      if (joined) {
        return Result.succeed(current.token());
      }
    }

    const { holding: made, placed } = yield* Effect.acquireRelease(
      open(root),
      (opened) => Effect.promise(opened.holding.release)
    );

    const refused = yield* placed;

    return Option.match(refused, {
      onNone: () => Result.succeed(made.token()),
      onSome: (holder) => Result.fail(holder),
    });
  });

  return {
    /**
     * Takes the lease for the scope without waiting: Granted, or HeldElsewhere naming the live holder. Activations in one
     * process share it; the last scope to close releases it. A refusal keeps no root.
     */
    acquire: Effect.gen(function* acquire() {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const tokens: string[] = [];

      for (const root of roots) {
        const taken = yield* take(root).pipe(
          Scope.provide(scope),
          Effect.tapError(() => Scope.close(scope, Exit.void))
        );

        if (Result.isFailure(taken)) {
          yield* Scope.close(scope, Exit.void);

          return taken.failure;
        }

        tokens.push(taken.success);
      }

      return new Granted({ token: tokens.join(" ") });
    }),
    /** The live holder in another process, if one holds any covered root. */
    holder: Effect.gen(function* holder() {
      for (const root of roots) {
        const found = yield* read(leaseIn(root));

        if (Option.isSome(found)) {
          const live = yield* liveHolder(found.value.text, found.value.mtime);

          if (Option.isSome(live)) {
            return live;
          }
        }
      }

      return Option.none<HeldElsewhere>();
    }),
    /** Completes once `grant` no longer holds the lease: a heartbeat found it gone or another holder's, or it was released. */
    lost: (grant: Granted) =>
      Effect.callback<undefined>((resume) => {
        const holdings = roots.map((root) => registry()[keyOf(root)]);
        let done = false;

        const finish = () => {
          if (!done) {
            done = true;
            resume(Effect.undefined);
          }
        };

        if (holdings.map((h) => h?.token() ?? "").join(" ") !== grant.token) {
          return finish();
        }

        const stops = holdings.map(
          (h) => h?.onLost(finish) ?? Function.constVoid
        );

        return Effect.sync(() => {
          for (const stop of stops) {
            stop();
          }
        });
      }),
    roots,
  };
});

/** The single-server lease over the state root (and the default root a custom one leaves). */
export class ServerLease extends Context.Service<
  ServerLease,
  Effect.Success<typeof make>
>()("directorate/ServerLease") {
  static readonly layer = Layer.effect(ServerLease, make);
}
