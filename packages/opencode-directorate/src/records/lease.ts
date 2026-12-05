import {
  Context,
  Deferred,
  Effect,
  Exit,
  Function,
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
import { openLeaseFile } from "#records/lease/file.ts";
import type { LeaseFile } from "#records/lease/file.ts";
import { openHolding } from "#records/lease/holding.ts";
import { LeaseGranted, LeaseOutcomeSchema } from "#records/lease/protocol.ts";
import type { HeldElsewhere } from "#records/lease/protocol.ts";
import { holdingKey, leaseRegistry } from "#records/lease/registry.ts";
import type { SharedHolding } from "#records/lease/registry.ts";
import { defaultStateRoot, StateRoot } from "#records/state-root.ts";

const coveredRoots = Effect.gen(function* coveredRoots() {
  const paths = yield* Path.Path;
  const stateRoot = paths.resolve(yield* StateRoot);

  return [
    ...Option.toArray(yield* defaultStateRoot).map((root) =>
      paths.resolve(root)
    ),
    stateRoot,
  ].filter((root, index, all) => all.indexOf(root) === index);
});

type RootTake = Result.Result<string, HeldElsewhere>;

const startHolding = (root: string, pid: number, files: LeaseFile["Service"]) =>
  Effect.acquireRelease(openHolding(root, pid, files), ({ holding }) =>
    Effect.promise(holding.release)
  ).pipe(
    Effect.map(({ holding, placed }) =>
      placed.pipe(
        Effect.map((refused): Option.Option<RootTake> =>
          Option.some(
            Option.match(refused, {
              onNone: () => Result.succeed(holding.token()),
              onSome: (holder) => Result.fail(holder),
            })
          )
        )
      )
    )
  );

const joinHolding = (current: SharedHolding) =>
  Effect.acquireRelease(Effect.sync(current.retain), (retained) =>
    retained ? Effect.promise(current.release) : Effect.void
  ).pipe(
    Effect.map((retained) =>
      retained
        ? Effect.promise(current.ready).pipe(
            Effect.map((ready): Option.Option<RootTake> =>
              ready
                ? Option.some(Result.succeed(current.token()))
                : Option.none()
            )
          )
        : Effect.promise(current.released).pipe(
            Effect.as(Option.none<RootTake>())
          )
    )
  );

const rootAcquisition = (pid: number, files: LeaseFile["Service"]) =>
  Effect.gen(function* prepareAcquisition() {
    const { withPermit } = yield* processLock("serverLease");

    const attempt = Effect.fnUntraced(function* attempt(
      root: string,
      key: string
    ) {
      const scope = yield* Scope.fork(yield* Effect.scope);

      return yield* withPermit(
        key,
        Effect.suspend(() => {
          const current = leaseRegistry()[key];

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

const grantLoss =
  (pid: number, roots: readonly string[]) => (grant: LeaseGranted) =>
    Effect.gen(function* awaitLoss() {
      const holdings = roots.map(
        (root) => leaseRegistry()[holdingKey(pid, root)]
      );

      if (
        holdings.map((holding) => holding?.token() ?? "").join(" ") !==
        grant.token
      ) {
        return;
      }

      const lost = yield* Deferred.make<undefined>();
      const run = Effect.runSyncWith(yield* Effect.context<never>());

      const finish = () => {
        run(Deferred.succeed(lost, undefined));
      };

      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          holdings.map(
            (holding) => holding?.onLost(finish) ?? Function.constVoid
          )
        ),
        () => Deferred.await(lost),
        (stops) =>
          Effect.sync(() => {
            for (const stop of stops) {
              stop();
            }
          })
      );
    });

const make = Effect.gen(function* make() {
  const { pid } = yield* ProcessIdentity;
  const roots = yield* coveredRoots;
  const files = yield* openLeaseFile;
  const take = yield* rootAcquisition(pid, files);

  const acquire = Effect.gen(function* acquire() {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const tokens: string[] = [];

    for (const root of roots) {
      const taken = yield* take(root).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void))
      );

      if (Result.isFailure(taken)) {
        yield* Scope.close(scope, Exit.void);

        return taken.failure;
      }

      tokens.push(taken.success);
    }

    return new LeaseGranted({ token: tokens.join(" ") });
  });

  const holder = Effect.gen(function* holder() {
    for (const root of roots) {
      const live = yield* files.holderAt(root);

      if (Option.isSome(live)) {
        return live;
      }
    }

    return Option.none<HeldElsewhere>();
  });

  return { acquire, holder, lost: grantLoss(pid, roots), roots };
});

export class ServerLease extends Context.Service<
  ServerLease,
  Effect.Success<typeof make>
>()("directorate/ServerLease") {
  static readonly layer = Layer.effect(ServerLease, make);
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
  lost: (token: string) => lease.lost(LeaseGranted.make({ token })),
});
