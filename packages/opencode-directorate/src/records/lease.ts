import {
  Context,
  Effect,
  Exit,
  Function,
  Layer,
  Option,
  Path,
  Result,
  Scope,
} from "effect";

import { Leased, ProcessIdentity, Refused } from "../platform/platform.ts";
import { openLeaseFile } from "./lease/file.ts";
import type { LeaseFile } from "./lease/file.ts";
import { openHolding } from "./lease/holding.ts";
import { LeaseGranted, LeaseOutcomeSchema } from "./lease/protocol.ts";
import type { HeldElsewhere } from "./lease/protocol.ts";
import { holdingKey, leaseRegistry } from "./lease/registry.ts";
import { defaultStateRoot, StateRoot } from "./state-root.ts";

export { LEASE_FILE } from "./lease/file.ts";

export { holdingMachine } from "./lease/machine/machine.ts";

export {
  HeldElsewhere,
  LeaseGranted,
  LeaseOutcomeSchema,
  LeaseUnplaced,
} from "./lease/protocol.ts";

export type { LeaseOutcome } from "./lease/protocol.ts";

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

const rootAcquisition = (pid: number, files: LeaseFile["Service"]) =>
  Effect.fnUntraced(function* take(root: string) {
    const current = leaseRegistry()[holdingKey(pid, root)];

    if (current !== undefined) {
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
      openHolding(root, pid, files),
      (opened) => Effect.promise(opened.holding.release)
    );

    const refused = yield* placed;

    return Option.match(refused, {
      onNone: () => Result.succeed(made.token()),
      onSome: (holder) => Result.fail(holder),
    });
  });

const grantLoss =
  (pid: number, roots: readonly string[]) => (grant: LeaseGranted) =>
    Effect.callback<undefined>((resume) => {
      const holdings = roots.map(
        (root) => leaseRegistry()[holdingKey(pid, root)]
      );

      let done = false;

      const finish = () => {
        if (!done) {
          done = true;
          resume(Effect.undefined);
        }
      };

      if (
        holdings.map((holding) => holding?.token() ?? "").join(" ") !==
        grant.token
      ) {
        return finish();
      }

      const stops = holdings.map(
        (holding) => holding?.onLost(finish) ?? Function.constVoid
      );

      return Effect.sync(() => {
        for (const stop of stops) {
          stop();
        }
      });
    });

const make = Effect.gen(function* make() {
  const { pid } = yield* ProcessIdentity;
  const roots = yield* coveredRoots;
  const files = yield* openLeaseFile;
  const take = rootAcquisition(pid, files);

  const acquire = Effect.gen(function* acquire() {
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
