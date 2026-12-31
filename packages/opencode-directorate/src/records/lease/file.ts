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

import { ignore } from "#platform/error.ts";
import { ProcessIdentity } from "#platform/platform.ts";
import { EpochMillis } from "#platform/stored.ts";
import {
  BeatOutputSchema,
  HeldElsewhere,
  LeaseUnplaced,
  Placed,
} from "#records/lease/protocol.ts";
import type { PlacementSchema } from "#records/lease/protocol.ts";
import { LeaseTokenSchema } from "#records/lease/token.ts";
import type { LeaseToken } from "#records/lease/token.ts";

/** Each process keeps its own heartbeat. Writer claims link to this file. */
export const stationRoot = (
  paths: Path.Path,
  root: string,
  identity: ProcessIdentity["Service"]
) =>
  paths.join(
    root,
    ".servers",
    `${encodeURIComponent(identity.host)}-${identity.pid}`
  );

export const LEASE_FILE = "server.lease";
const leaseStaleAge = Duration.seconds(90);
const placeAttempts = 3;

export const StoredLease = Schema.fromJsonString(
  Schema.Struct({
    acquiredAt: EpochMillis,
    host: Schema.String,
    pid: Schema.Finite,
    token: LeaseTokenSchema,
  })
);

const decodeLease = Schema.decodeUnknownOption(StoredLease);
const encodeLease = Schema.encodeSync(StoredLease);

const isHeldBy = (text: string, token: LeaseToken) =>
  Option.exists(decodeLease(text), (lease) => lease.token === token);

class LeaseContended extends Schema.TaggedError<
  LeaseContended,
  { readonly brand: unique symbol }
>()("LeaseContended", { message: Schema.String }) {}

const IncumbentSchema = Schema.TaggedUnion({
  ForeignHostRefusal: { holder: HeldElsewhere },
  OrphanedRecord: {},
  OwnLeftover: {},
  SameHostPidProbe: { pid: Schema.Finite },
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
    return IncumbentSchema.cases.ForeignHostRefusal.make({
      holder: new HeldElsewhere({ host: lease.host, pid: lease.pid }),
    });
  }

  return lease.pid === pid
    ? IncumbentSchema.cases.OwnLeftover.make({})
    : IncumbentSchema.cases.SameHostPidProbe.make({ pid: lease.pid });
};

const leaseObservation = (fs: FileSystem.FileSystem) =>
  Effect.fnUntraced(function* read(file: string) {
    const observed = yield* DateTime.now;

    return yield* Effect.all(
      { info: fs.stat(file), text: fs.readFileString(file) },
      { concurrency: 1 }
    ).pipe(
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

const liveHolderCheck = (identity: ProcessIdentity["Service"]) =>
  Effect.fnUntraced(function* liveHolder(
    text: string,
    refreshed: DateTime.Utc
  ) {
    const now = yield* DateTime.now;
    const lease = Option.getOrUndefined(decodeLease(text));

    const incumbent = judgeIncumbent(
      lease,
      isStale(now, refreshed),
      identity.host,
      identity.pid
    );

    return yield* IncumbentSchema.match(incumbent, {
      ForeignHostRefusal: ({ holder }) => Effect.succeedSome(holder),
      OrphanedRecord: () => Effect.succeedNone,
      OwnLeftover: () => Effect.succeedNone,
      SameHostPidProbe: ({ pid }) =>
        identity
          .isAlive(pid)
          .pipe(
            Effect.map((alive) =>
              alive ? Option.some(new HeldElsewhere({ pid })) : Option.none()
            )
          ),
      StoppedHeartbeating: () => Effect.succeedNone,
    });
  });

const leaseFileSteps = (
  fs: FileSystem.FileSystem,
  paths: Path.Path,
  identity: ProcessIdentity["Service"]
) => {
  const leaseIn = (root: string) => paths.join(root, LEASE_FILE);
  const read = leaseObservation(fs);
  const remove = removeJudgedLease(fs);
  const liveHolder = liveHolderCheck(identity);

  return {
    host: identity.host,
    leaseIn,
    liveHolder,
    pid: identity.pid,
    read,
    remove,
  };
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

const placeLeaseOf = (fs: FileSystem.FileSystem, steps: LeaseFileSteps) => {
  const { host, leaseIn, pid } = steps;
  const tryClaimByLink = claimByLink(fs, steps);

  const place = Effect.fnUntraced(function* place(
    root: string,
    token: LeaseToken
  ) {
    const file = leaseIn(root);
    const placedAt = yield* DateTime.now;
    const acquiredAt = EpochMillis.make(DateTime.toEpochMillis(placedAt));

    yield* fs.makeDirectory(root, { recursive: true });

    const sibling = yield* fs.makeTempFileScoped({
      directory: root,
      prefix: ".server.lease-",
    });

    yield* fs.writeFileString(
      sibling,
      encodeLease({ acquiredAt, host, pid, token })
    );

    const mtime = DateTime.toDateUtc(placedAt);
    yield* fs.utimes(sibling, mtime, mtime);

    return yield* tryClaimByLink(sibling, file).pipe(
      Effect.retry({
        times: placeAttempts - 1,
        while: Schema.is(LeaseContended),
      })
    );
  }, Effect.scoped);

  return (root: string, token: LeaseToken) =>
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
    function* refreshOwnedMtime(file: string, token: LeaseToken) {
      const found = yield* read(file);

      if (Option.isNone(found) || !isHeldBy(found.value.text, token)) {
        return BeatOutputSchema.cases.LeaseLost.make({});
      }

      const now = yield* DateTime.now;

      yield* fs.utimes(file, DateTime.toDateUtc(now), DateTime.toDateUtc(now));

      return BeatOutputSchema.cases.LeaseKept.make({});
    },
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

  const vacate = Effect.fnUntraced(function* vacate(
    root: string,
    token: LeaseToken
  ) {
    const file = leaseIn(root);
    const found = yield* read(file);

    if (Option.isSome(found) && isHeldBy(found.value.text, token)) {
      yield* remove(file, found.value.text);
    }
  });

  return {
    beat: (root: string, token: LeaseToken) =>
      refreshOwnedMtime(leaseIn(root), token),
    holderAt,
    place: placeLeaseOf(fs, steps),
    vacate: (root: string, token: LeaseToken) =>
      vacate(root, token).pipe(ignore(`releasing the server lease in ${root}`)),
  };
}).pipe(Effect.withSpan("Directorate.openLeaseFile"));

export class LeaseFile extends Context.Service<
  LeaseFile,
  Effect.Success<typeof openLeaseFile>
>()("directorate/LeaseFile") {}
