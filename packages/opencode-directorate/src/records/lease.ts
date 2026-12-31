import {
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Path,
  Result,
  Scope,
} from "effect";

import {
  Leased,
  ProcessIdentity,
  processLock,
  Refused,
} from "#platform/platform.ts";
import { openLeaseFile, stationRoot } from "#records/lease/file.ts";
import type { LeaseFile } from "#records/lease/file.ts";
import { openHolding } from "#records/lease/holding.ts";
import type { SharedHolding } from "#records/lease/holding.ts";
import {
  LeaseGranted,
  LeaseOutcomeSchema,
  LeaseUnplaced,
} from "#records/lease/protocol.ts";
import type { HeldElsewhere } from "#records/lease/protocol.ts";
import { holdingKey, leaseRegistry } from "#records/lease/registry.ts";
import type { LeaseToken } from "#records/lease/token.ts";
import { StateRoot } from "#records/state-root.ts";

export { stationRoot } from "#records/lease/file.ts";

type RootTake = Result.Result<LeaseToken, HeldElsewhere>;

const startHolding = (root: string, pid: number, files: LeaseFile["Service"]) =>
  Effect.acquireRelease(
    openHolding(root, pid, files),
    ({ holding }) => holding.release
  ).pipe(
    Effect.map(({ holding, placed }) =>
      placed.pipe(
        Effect.map((refused): Option.Option<RootTake> =>
          Option.some(
            Option.match(refused, {
              onNone: () => Result.succeed(holding.token),
              onSome: (holder) => Result.fail(holder),
            })
          )
        )
      )
    )
  );

const joinHolding = (current: SharedHolding) =>
  Effect.acquireRelease(Effect.sync(current.retain), (retained) =>
    retained ? current.release : Effect.void
  ).pipe(
    Effect.map((retained) =>
      retained
        ? current.ready.pipe(
            Effect.map((ready): Option.Option<RootTake> =>
              ready ? Option.some(Result.succeed(current.token)) : Option.none()
            )
          )
        : current.released.pipe(Effect.as(Option.none<RootTake>()))
    )
  );

const rootAcquisition = Effect.fnUntraced(function* prepareAcquisition(
  pid: number,
  files: LeaseFile["Service"]
) {
  const { withPermit } = yield* processLock("serverLease");

  const attempt = Effect.fnUntraced(function* attempt(
    root: string,
    key: string
  ) {
    const scope = yield* Scope.fork(yield* Effect.scope);

    return yield* withPermit(
      key,
      Effect.suspend(() => {
        const current = leaseRegistry().get(key);

        return current === undefined
          ? startHolding(root, pid, files)
          : joinHolding(current);
      })
    ).pipe(
      Scope.provide(scope),
      Effect.flatten,
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value)
          ? Effect.void
          : Scope.close(scope, Exit.void)
      )
    );
  });

  return (root: string) =>
    attempt(root, holdingKey(pid, root)).pipe(
      Effect.repeat({ until: Option.isSome }),
      Effect.map(Option.getOrThrow)
    );
});

const make = Effect.gen(function* make() {
  const { pid } = yield* ProcessIdentity;
  const paths = yield* Path.Path;
  const root = paths.resolve(yield* StateRoot);
  const files = yield* openLeaseFile;
  const take = yield* rootAcquisition(pid, files);

  const acquire = Effect.gen(function* acquire() {
    const scope = yield* Scope.fork(yield* Effect.scope);

    const taken = yield* take(root).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void))
    );

    if (Result.isFailure(taken)) {
      yield* Scope.close(scope, Exit.void);

      return taken.failure;
    }

    return new LeaseGranted({ token: taken.success });
  });

  const lost = Effect.fnUntraced(function* lost(grant: LeaseGranted) {
    const holding = leaseRegistry().get(holdingKey(pid, root));

    if (holding?.token === grant.token) {
      yield* holding.lost;
    }
  });

  return { acquire, holder: files.holderAt(root), lost, roots: [root] };
});

const station = Effect.gen(function* station() {
  const root = yield* StateRoot;
  const identity = yield* ProcessIdentity;
  const paths = yield* Path.Path;
  const files = yield* openLeaseFile;

  const heartbeat = yield* make.pipe(
    Effect.provideService(StateRoot, stationRoot(paths, root, identity))
  );

  // Compat: older versions hold the root lease for their entire lifetime.
  const legacy = files.holderAt(root);

  return {
    ...heartbeat,
    acquire: legacy.pipe(
      Effect.mapError(
        (failure) => new LeaseUnplaced({ message: failure.message })
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => heartbeat.acquire,
          onSome: Effect.succeed,
        })
      )
    ),
    holder: legacy.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => heartbeat.holder,
          onSome: Effect.succeedSome,
        })
      )
    ),
  };
});

export class ServerLease extends Context.Service<
  ServerLease,
  Effect.Success<typeof make>
>()("directorate/ServerLease") {
  static readonly make = make;
  static readonly station = Layer.effect(this, station);
  static readonly layer = Layer.effect(this, this.make);
}

export const stationLease = (lease: ServerLease["Service"]) => ({
  acquire: lease.acquire.pipe(
    Effect.map(
      LeaseOutcomeSchema.match({
        Granted: ({ token }) => Leased.make({ token }),
        HeldElsewhere: (held) =>
          held.host === undefined
            ? Refused.make({ pid: held.pid })
            : Refused.make({ host: held.host, pid: held.pid }),
      })
    )
  ),
  holder: lease.holder.pipe(
    Effect.map(
      Option.map((held) =>
        held.host === undefined
          ? Refused.make({ pid: held.pid })
          : Refused.make({ host: held.host, pid: held.pid })
      )
    )
  ),
  lost: (token: LeaseToken) => lease.lost(LeaseGranted.make({ token })),
});
