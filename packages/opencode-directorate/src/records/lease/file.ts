import { hostname } from "node:os";

import {
  Cause,
  Context,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Random,
  Result,
  Schema,
} from "effect";

import { ignore } from "../../platform/error.ts";
import { ProcessIdentity } from "../../platform/platform.ts";
import { currentEpochMillis, EpochMillis } from "../../platform/stored.ts";
import {
  BeatOutputSchema,
  HeldElsewhere,
  LeaseUnplaced,
  Placed,
} from "./protocol.ts";
import type { PlacementSchema } from "./protocol.ts";

/** The lease file inside each covered root. */
export const LEASE_FILE = "server.lease";
export const leaseStaleAge = Duration.seconds(90);
const placeAttempts = 3;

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

const IncumbentSchema = Schema.TaggedUnion({
  ForeignHolder: { holder: HeldElsewhere },
  LocalPid: { pid: Schema.Finite },
  OrphanedRecord: {},
  OwnLeftover: {},
  StoppedHeartbeating: {},
});

const isStale = (now: DateTime.Utc, refreshed: DateTime.Utc) =>
  DateTime.toEpochMillis(now) - DateTime.toEpochMillis(refreshed) >
  Duration.toMillis(leaseStaleAge);

const judgeIncumbent = (
  lease: typeof StoredLease.Type | undefined,
  stale: boolean,
  host: string,
  pid: number
) => {
  if (lease === undefined) {
    return IncumbentSchema.cases.OrphanedRecord.make({});
  }

  if (stale) {
    return IncumbentSchema.cases.StoppedHeartbeating.make({});
  }

  if (lease.host !== host) {
    return IncumbentSchema.cases.ForeignHolder.make({
      holder: new HeldElsewhere({ host: lease.host, pid: lease.pid }),
    });
  }

  return lease.pid === pid
    ? IncumbentSchema.cases.OwnLeftover.make({})
    : IncumbentSchema.cases.LocalPid.make({ pid: lease.pid });
};

const leaseObservation = (fs: FileSystem.FileSystem) =>
  Effect.fnUntraced(function* read(file: string) {
    const observed = yield* DateTime.now;

    return yield* Effect.all({
      info: fs.stat(file),
      text: fs.readFileString(file),
    }).pipe(
      Effect.map(({ info, text }) =>
        Option.some({
          refreshed: Option.match(info.mtime, {
            onNone: () => observed,
            onSome: (modified) =>
              DateTime.mapEpochMillis(observed, () => modified.getTime()),
          }),
          text,
        })
      ),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone)
    );
  });

/**
 * Removes the lease `file` if it still reads `judged`: moved aside first, so a lease placed since it was judged is moved
 * back instead of deleted. If yet another was placed meanwhile, the moved lease is lost and its holder's heartbeat finds
 * that out.
 */
const removeJudgedLease = (fs: FileSystem.FileSystem) =>
  Effect.fnUntraced(function* remove(file: string, judged: string) {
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

const liveHolderCheck = (host: string, identity: ProcessIdentity["Service"]) =>
  Effect.fnUntraced(function* liveHolder(
    text: string,
    refreshed: DateTime.Utc
  ) {
    const now = yield* DateTime.now;
    const lease = Option.getOrUndefined(decodeLease(text));

    const incumbent = judgeIncumbent(
      lease,
      isStale(now, refreshed),
      host,
      identity.pid
    );

    return yield* IncumbentSchema.match(incumbent, {
      ForeignHolder: ({ holder }) => Effect.succeedSome(holder),
      LocalPid: ({ pid }) =>
        identity
          .isAlive(pid)
          .pipe(
            Effect.map((alive) =>
              alive ? Option.some(new HeldElsewhere({ pid })) : Option.none()
            )
          ),
      OrphanedRecord: () => Effect.succeedNone,
      OwnLeftover: () => Effect.succeedNone,
      StoppedHeartbeating: () => Effect.succeedNone,
    });
  });

const leaseFileSteps = (
  fs: FileSystem.FileSystem,
  paths: Path.Path,
  identity: ProcessIdentity["Service"]
) => {
  const host = hostname();
  const leaseIn = (root: string) => paths.join(root, LEASE_FILE);
  const read = leaseObservation(fs);
  const remove = removeJudgedLease(fs);
  const liveHolder = liveHolderCheck(host, identity);

  return { host, leaseIn, liveHolder, pid: identity.pid, read, remove };
};

type LeaseFileSteps = ReturnType<typeof leaseFileSteps>;

const claimByLink = (
  fs: FileSystem.FileSystem,
  { liveHolder, read, remove }: LeaseFileSteps
) =>
  Effect.fnUntraced(function* tryClaimByLink(sibling: string, file: string) {
    const linked = yield* Effect.result(fs.link(sibling, file));

    if (Result.isSuccess(linked)) {
      return Option.none<HeldElsewhere>();
    }

    const found = yield* read(file);

    if (Option.isSome(found)) {
      const holder = yield* liveHolder(found.value.text, found.value.refreshed);

      if (Option.isSome(holder)) {
        return holder;
      }

      yield* remove(file, found.value.text);
    }

    return yield* new LeaseContended({ message: String(linked.failure) });
  });

/**
 * Places this process's lease in `root`, or finds the live holder that keeps it. A link that loses to a lease it then
 * finds orphaned removes that lease and links again, PLACE_ATTEMPTS times in all.
 */
const placeLeaseOf = (fs: FileSystem.FileSystem, steps: LeaseFileSteps) => {
  const { host, leaseIn, pid } = steps;
  const tryClaimByLink = claimByLink(fs, steps);

  const place = Effect.fnUntraced(function* place(root: string, token: string) {
    const file = leaseIn(root);
    const acquiredAt = yield* currentEpochMillis;

    yield* fs.makeDirectory(root, { recursive: true });

    const sibling = yield* fs.makeTempFileScoped({
      directory: root,
      prefix: ".server.lease-",
    });

    yield* fs.writeFileString(
      sibling,
      encodeLease({ acquiredAt, host, pid, token })
    );
    yield* fs.utimes(sibling, new Date(acquiredAt), new Date(acquiredAt));

    return yield* tryClaimByLink(sibling, file).pipe(
      Effect.retry({
        times: placeAttempts - 1,
        while: Schema.is(LeaseContended),
      })
    );
  }, Effect.scoped);

  return (root: string, token: string) =>
    place(root, token).pipe(
      Effect.map(
        Option.match({
          onNone: (): typeof PlacementSchema.Type => Placed.make({}),
          onSome: (holder) => holder,
        })
      ),
      Effect.catchCause((cause) =>
        Effect.succeed(new LeaseUnplaced({ message: Cause.pretty(cause) }))
      )
    );
};

export const openLeaseFile = Effect.gen(function* openLeaseFile() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const identity = yield* ProcessIdentity;
  const steps = leaseFileSteps(fs, paths, identity);
  const { leaseIn, liveHolder, read, remove } = steps;

  const holderAt = Effect.fnUntraced(function* holderAt(root: string) {
    const found = yield* read(leaseIn(root));

    return Option.isSome(found)
      ? yield* liveHolder(found.value.text, found.value.refreshed)
      : Option.none<HeldElsewhere>();
  });

  const refreshOwnedMtime = Effect.fnUntraced(
    function* refreshOwnedMtime(file: string, token: string) {
      const found = yield* read(file);

      if (Option.isNone(found) || !isHeldBy(found.value.text, token)) {
        return BeatOutputSchema.cases.LeaseLost.make({});
      }

      const now = yield* DateTime.now;

      yield* fs.utimes(file, DateTime.toDateUtc(now), DateTime.toDateUtc(now));

      return BeatOutputSchema.cases.LeaseKept.make({});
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
        Effect.orElseSucceed(() => BeatOutputSchema.cases.LeaseKept.make({}))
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

  return {
    beat: (root: string, token: string) =>
      refreshOwnedMtime(leaseIn(root), token),
    holderAt,
    place: placeLeaseOf(fs, steps),
    vacate: (root: string, token: string) =>
      vacate(root, token).pipe(ignore(`releasing the server lease in ${root}`)),
  };
});

/** What the holding machine's effects reach: the lease file's steps, and the holding's listeners for its loss. */
export class LeaseFile extends Context.Service<
  LeaseFile,
  Effect.Success<typeof openLeaseFile>
>()("directorate/LeaseFile") {}
