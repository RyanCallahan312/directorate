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
  Clock,
  Config,
  Context,
  Effect,
  Exit,
  Fiber,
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
import { ProcessIdentity } from "../platform/platform.ts";
import { StateRoot } from "./state-root.ts";

/** The lease file inside each covered root. */
export const LEASE_FILE = "server.lease";

/** How often a holder refreshes its lease. */
export const HEARTBEAT_MS = 15_000;

/** A lease without a heartbeat for this long is orphaned: six missed heartbeats. */
export const STALE_MS = 90_000;

/** Placements tried before giving up when reclaimers race. */
const PLACE_ATTEMPTS = 3;

/** Another OpenCode server process holds the lease: the text a model or user reads in place of a refused tool. */
export class ServerElsewhere extends Schema.TaggedError<
  ServerElsewhere,
  { readonly brand: unique symbol }
>()("ServerElsewhere", {
  host: Schema.optionalKey(Schema.String),
  pid: Schema.Finite,
}) {
  override get message() {
    const on = this.host === undefined ? "" : ` on ${this.host}`;

    return `The Directorate is already running in OpenCode server process ${this.pid}${on}; this server stays on standby and takes over once that process exits. Use the Directorate in that server, or stop it.`;
  }
}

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
    acquiredAt: Schema.Finite,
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

const nothingToDrop = () => Promise.resolve();

/**
 * One process's holding of one root's lease, counted across its activations. It holds only closures over plain data,
 * because reloads load other copies of this module that must share it. `forget` removes it from the registry; `drop`
 * (given once the lease is placed) stops the heartbeat and removes the lease file.
 */
const holding = (token: string, forget: () => void) => {
  let count = 0;
  let settled = false;
  let held = false;
  let lost = false;
  let released = false;
  let listeners: (() => void)[] = [];
  let drop = nothingToDrop;
  const ready = Promise.withResolvers<boolean>();

  const shared = {
    /** Calls `listener` once the lease is lost (at once if it already is); returns the unsubscribe. */
    onLost: (listener: () => void) => {
      if (lost) {
        listener();

        return Function.constVoid;
      }

      listeners = [...listeners, listener];

      return () => {
        listeners = listeners.filter((other) => other !== listener);
      };
    },
    /** Resolves once placement settles: whether this process holds the lease. */
    ready: () => ready.promise,
    /** Drops one user; the last one removes the lease. */
    release: () => {
      count -= 1;

      if (count > 0 || released) {
        return Promise.resolve();
      }

      released = true;
      forget();

      return held && !lost ? drop() : Promise.resolve();
    },
    /** Counts one more user unless the holding was refused, lost, or released. */
    retain: () => {
      if (lost || released || (settled && !held)) {
        return false;
      }

      count += 1;

      return true;
    },
    token: () => token,
  };

  return {
    lose: () => {
      if (lost) {
        return;
      }

      lost = true;
      forget();

      const notify = listeners;

      listeners = [];

      for (const listener of notify) {
        listener();
      }
    },
    settle: (placed: boolean, release: () => Promise<void>) => {
      settled = true;
      held = placed;
      drop = release;

      if (!placed) {
        forget();
      }

      ready.resolve(placed);
    },
    shared,
  };
};

type Holding = ReturnType<typeof holding>["shared"];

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

/** The default state root, when the environment names one, as StateRoot resolves it without DIRECTORATE_STATE_DIR. */
const defaultRoot = Effect.gen(function* defaultRoot() {
  const path = yield* Path.Path;

  return yield* Config.NonEmptyString("XDG_STATE_HOME").pipe(
    Config.map((dir) => path.join(dir, "opencode-directorate")),
    Config.orElse(() =>
      Config.NonEmptyString("HOME").pipe(
        Config.orElse(() => Config.NonEmptyString("USERPROFILE")),
        Config.map((home) =>
          path.join(home, ".local", "state", "opencode-directorate")
        )
      )
    ),
    Config.option
  );
}).pipe(Effect.orDie);

const make = Effect.gen(function* make() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const identity = yield* ProcessIdentity;
  const stateRoot = paths.resolve(yield* StateRoot);
  const host = hostname();

  const roots = [
    ...Option.toArray(yield* defaultRoot).map((r) => paths.resolve(r)),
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
  const foreign = Effect.fnUntraced(function* foreign(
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

  /** Places this process's lease in `root`, or finds the live holder that keeps it. */
  const place = Effect.fnUntraced(function* place(root: string, token: string) {
    const file = leaseIn(root);
    const now = yield* Clock.currentTimeMillis;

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

    for (let attempt = 1; ; attempt += 1) {
      const linked = yield* Effect.result(fs.link(tmp, file));

      if (Result.isSuccess(linked)) {
        return Option.none<HeldElsewhere>();
      }

      const found = yield* read(file);

      if (Option.isSome(found)) {
        const holder = yield* foreign(found.value.text, found.value.mtime);

        if (Option.isSome(holder)) {
          return holder;
        }

        yield* remove(file, found.value.text);
      }

      if (attempt >= PLACE_ATTEMPTS) {
        return yield* linked.failure;
      }
    }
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

  const heartbeat = Effect.fnUntraced(function* heartbeat(
    root: string,
    token: string,
    lose: () => void
  ) {
    let ours = true;

    while (ours) {
      yield* Effect.sleep(HEARTBEAT_MS);
      ours = yield* beat(leaseIn(root), token);
    }

    lose();
  });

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

  /** A new holding of `root` for this process, registered before placement so this process's other activations share it. */
  const open = Effect.fnUntraced(function* open(root: string) {
    const key = keyOf(root);
    const context = yield* Effect.context<never>();
    const token = `${identity.pid}-${yield* Clock.currentTimeMillis}-${yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)}`;

    const made = holding(token, () => {
      const holdings = registry();

      if (holdings[key] === made.shared) {
        Reflect.deleteProperty(holdings, key);
      }
    });

    made.shared.retain();
    registry()[key] = made.shared;

    const placed = yield* Effect.exit(place(root, token));

    if (Exit.isSuccess(placed) && Option.isNone(placed.value)) {
      // The heartbeat belongs to the holding, not to the activation that placed it: it stops with the last release.
      const fiber = yield* Effect.forkDetach(
        Effect.interruptible(heartbeat(root, token, made.lose))
      );

      made.settle(true, () =>
        Effect.runPromiseWith(context)(
          Fiber.interrupt(fiber).pipe(
            Effect.andThen(vacate(root, token)),
            ignore(`releasing the server lease in ${root}`)
          )
        )
      );
    } else {
      made.settle(false, nothingToDrop);
    }

    return { holding: made.shared, placed };
  });

  /** This process's holding of `root`, shared with its other activations, or the holder that refuses it. */
  const take = Effect.fnUntraced(function* take(root: string) {
    const current = registry()[keyOf(root)];

    if (current !== undefined) {
      const joined = yield* Effect.acquireRelease(
        Effect.sync(() => current.retain()).pipe(
          Effect.flatMap((retained) =>
            retained ? Effect.promise(current.ready) : Effect.succeed(false)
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
          const live = yield* foreign(found.value.text, found.value.mtime);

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
