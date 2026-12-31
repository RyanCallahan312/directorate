import {
  Clock,
  Effect,
  Exit,
  Scope,
  FileSystem,
  Option,
  Path,
  Random,
  Schedule,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";

import { ignore } from "#platform/error.ts";
import {
  ClaimContested,
  ProcessIdentity,
  processLock,
  reviewClaim,
} from "#platform/platform.ts";
import type { ClaimKey } from "#platform/platform.ts";
import { EpochMillis } from "#platform/stored.ts";
import { encodeUtf8 } from "#platform/utf8.ts";
import { stationRoot, LEASE_FILE, StoredLease } from "#records/lease/file.ts";
import { LeaseTokenSchema } from "#records/lease/token.ts";
import { StateRoot } from "#records/state-root.ts";
import type { SealId } from "#seal/seal-id.ts";

class ResourceBusy extends Schema.TaggedError<
  ResourceBusy,
  { readonly brand: unique symbol }
>()("ResourceBusy", {
  path: Schema.String,
}) {
  override get message() {
    return `Another Directorate operation holds ${this.path}. Try again.`;
  }
}

const markerSuffix = /^(?:(?<startedAt>\d+)-)?\d+-\d+$/u;
const decodeLease = Schema.decodeUnknownOption(StoredLease);
const isBusy = Schema.is(ResourceBusy);
const encodeLease = Schema.encodeSync(StoredLease);

const nonce = Effect.gen(function* nonce() {
  return `${yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)}-${yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)}`;
});

/**
 * Publish before looking for competitors. Of two overlapping attempts at least the later
 * scan sees the earlier marker, or its owner has already finished. Simultaneous contenders
 * can both back off. Each attempt removes only its own name, even during crash recovery.
 */
export const resourcePermits = Effect.gen(function* resourcePermits() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const identity = yield* ProcessIdentity;

  /** An old mtime cannot fence a paused writer. Temporary claims never heartbeat. */
  const abandoned = Effect.fnUntraced(function* abandoned(
    text: string,
    startedAt: string | undefined
  ) {
    const lease = Option.getOrUndefined(decodeLease(text));

    if (lease === undefined || lease.host !== identity.host) {
      return false;
    }

    if (lease.pid === identity.pid) {
      return startedAt !== undefined && Number(startedAt) < identity.startedAt;
    }

    return !(yield* identity.isAlive(lease.pid));
  });

  const hold = Effect.fnUntraced(function* hold(at: string, source: string) {
    const directory = paths.dirname(at);
    const prefix = `${paths.basename(at)}.claim-`;
    const mine = `${prefix}${identity.startedAt}-${yield* nonce}`;
    const marker = paths.join(directory, mine);

    yield* Effect.acquireRelease(fs.link(source, marker), () =>
      fs
        .remove(marker, { force: true })
        .pipe(ignore(`releasing ${marker}`, "Warn"))
    );

    for (const name of yield* fs.readDirectory(directory)) {
      if (name === mine || !name.startsWith(prefix)) {
        continue;
      }

      const suffix = markerSuffix.exec(name.slice(prefix.length));

      if (suffix === null) {
        continue;
      }

      const peer = paths.join(directory, name);

      const text = yield* fs
        .readFileString(peer)
        .pipe(
          Effect.catchReason(
            "PlatformError",
            "NotFound",
            () => Effect.undefined
          )
        );

      if (text === undefined) {
        continue;
      }

      if (!(yield* abandoned(text, suffix.groups?.["startedAt"]))) {
        return yield* new ResourceBusy({ path: at });
      }

      yield* fs.remove(peer, { force: true });
    }

    return yield* Effect.undefined;
  });

  const prepare = Effect.fnUntraced(function* prepare(at: string) {
    const source = yield* fs.makeTempFileScoped({
      directory: paths.dirname(at),
      prefix: ".directorate-claim-",
    });

    const acquiredAt = EpochMillis.make(yield* Clock.currentTimeMillis);
    yield* fs.writeFile(
      source,
      encodeUtf8(
        encodeLease({
          acquiredAt,
          host: identity.host,
          pid: identity.pid,
          token: LeaseTokenSchema.make(yield* nonce),
        })
      )
    );

    return source;
  });

  const temporary = Effect.fnUntraced(function* temporary(at: string) {
    return yield* hold(at, yield* prepare(at));
  });

  const wait = Effect.fnUntraced(function* wait(
    at: string,
    heartbeat?: string
  ) {
    const source = heartbeat ?? (yield* prepare(at));
    const parent = yield* Effect.scope;

    const take = Effect.fnUntraced(function* take() {
      const attempt = yield* Scope.fork(parent);
      yield* hold(at, source).pipe(
        Scope.provide(attempt),
        Effect.onError(() => Scope.close(attempt, Exit.void))
      );
    });

    yield* take().pipe(
      Effect.retry({
        schedule: Schedule.spaced("25 millis").pipe(Schedule.jittered),
        times: 200,
        while: isBusy,
      })
    );
  });

  return { hold, temporary, wait };
}).pipe(Effect.withSpan("Directorate.resourcePermits"));

export const recordClaims = Effect.gen(function* recordClaims() {
  const root = yield* StateRoot;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const identity = yield* ProcessIdentity;
  const permits = yield* resourcePermits;
  const boots = yield* processLock("boot");
  const directory = paths.join(root, ".claims");
  const heartbeat = paths.join(stationRoot(paths, root, identity), LEASE_FILE);
  const ensure = fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const at = (key: string) => paths.join(directory, encodeURIComponent(key));

  const maintain = <A, E, R>(seal: SealId, body: Effect.Effect<A, E, R>) =>
    ensure.pipe(
      Effect.andThen(permits.temporary(at(reviewClaim(seal)))),
      Effect.matchEffect({
        onFailure: (error) =>
          isBusy(error) ? Effect.succeed(false) : Effect.fail(error),
        onSuccess: () => Effect.as(body, true),
      }),
      Effect.scoped
    );

  return {
    at,
    ensure,
    heartbeat,
    permits,
    boot: <A, E, R>(body: Effect.Effect<A, E, R>) =>
      boots.withPermit(
        paths.resolve(root),
        ensure.pipe(
          Effect.andThen(
            permits.wait(paths.join(directory, "boot"), heartbeat)
          ),
          Effect.andThen(body),
          Effect.scoped
        )
      ),
    maintain,
  };
}).pipe(Effect.withSpan("Directorate.recordClaims"));

export const writerPermit = Effect.gen(function* writerPermit() {
  const { ensure, heartbeat, at, permits } = yield* recordClaims;
  const digest = yield* Digest.Digest;

  return Effect.fn("RecordClaims.writer")(function* writer(key: ClaimKey) {
    const name = key.startsWith("review:")
      ? key
      : yield* digest.digestHex(Digest.sha256, encodeUtf8(key));

    yield* ensure.pipe(
      Effect.andThen(permits.hold(at(name), heartbeat)),
      Effect.mapError((failure) =>
        isBusy(failure)
          ? new ClaimContested({ key })
          : new ClaimContested({ key, detail: failure.message })
      )
    );
  });
}).pipe(Effect.withSpan("Directorate.writerPermit"));
