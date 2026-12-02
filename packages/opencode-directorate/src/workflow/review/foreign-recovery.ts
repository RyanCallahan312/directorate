import { withActorScope } from "@xstate/effect";
import { Context, Deferred, Effect, Exit } from "effect";
import type { Fiber } from "effect";

import { settleChildren } from "../../feature/dispatch/dispatch.ts";
import { ignore } from "../../platform/error.ts";
import { Host } from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import { ReviewDoor, SessionRouting } from "../../seal/seal.ts";
import { commitResult } from "./door.ts";
import { ForeignOutcomeSchema } from "./protocol.ts";
import type {
  ForeignTurnSchema,
  ReviewRecoveryTurnSchema,
} from "./protocol.ts";

type ForeignTurn = typeof ForeignTurnSchema.Type;

type ForeignOutcome = typeof ForeignOutcomeSchema.Type;

type Turn = typeof ReviewRecoveryTurnSchema.Type;

const reserve = (turn: Turn) => {
  let worker: Fiber.Fiber<unknown> | undefined;
  const lifetime = Deferred.makeUnsafe<boolean>();
  let retired = false;

  return {
    lifetime,
    register: (fiber: Fiber.Fiber<unknown>) => {
      worker = fiber;

      if (retired) {
        fiber.interruptUnsafe();
      }
    },
    retire: () => {
      retired = true;
      Deferred.doneUnsafe(lifetime, Exit.succeed(false));
      worker?.interruptUnsafe();
      worker = undefined;
    },
    retired: () => retired,
    turn,
  };
};

const recoverForeignTurn = ({ id, seal }: ForeignTurn) =>
  settleChildren(seal).pipe(
    ignore(`could not recover review ${id}`, "Warn"),
    Effect.andThen(commitResult(id, "unchanged"))
  );

const reportOutcome = (
  input: ForeignTurn,
  signal: (outcome: ForeignOutcome) => void,
  exit: Exit.Exit<Effect.Success<ReturnType<typeof recoverForeignTurn>>>
) =>
  Effect.sync(() => {
    signal(
      ForeignOutcomeSchema.make({
        holder: input.holder,
        result: Exit.isSuccess(exit) ? exit.value : undefined,
        turn: input.turn,
        version: input.version,
      })
    );
  });

export const foreignRecoveryProducer = Effect.gen(function* foreignRecovery() {
  const dependencies = yield* Effect.context<
    Records | Host | ReviewDoor | SessionRouting
  >().pipe(Effect.map(Context.pick(Records, Host, ReviewDoor, SessionRouting)));

  let current: ReturnType<typeof reserve> | undefined;

  const slotOf = (turn: Turn) => {
    if (current === undefined || current.turn < turn) {
      current = reserve(turn);
    }

    return current.turn === turn ? current : undefined;
  };

  const own = (turn: Turn) =>
    Effect.suspend(() => {
      const slot = slotOf(turn);

      return slot === undefined
        ? Effect.undefined
        : Effect.acquireUseRelease(
            Effect.succeed(slot),
            ({ lifetime }) =>
              Deferred.succeed(lifetime, true).pipe(
                Effect.andThen(Effect.never)
              ),
            ({ retire }) => Effect.sync(retire)
          );
    });

  const start = Effect.fnUntraced(function* start(
    input: ForeignTurn,
    signal: (outcome: ForeignOutcome) => void
  ) {
    const slot = slotOf(input.turn);

    if (slot === undefined || slot.retired()) {
      return;
    }

    const armed = yield* Deferred.await(slot.lifetime);

    if (!armed || slot.retired()) {
      return;
    }

    const worker = yield* withActorScope(
      Effect.suspend(() =>
        slot.retired()
          ? Effect.void
          : Effect.scoped(recoverForeignTurn(input)).pipe(
              Effect.provideContext(dependencies),
              Effect.exit,
              Effect.tap((exit) => reportOutcome(input, signal, exit))
            )
      ).pipe(Effect.forkScoped)
    );

    slot.register(worker);
  });

  return { own, start };
});

export class RecoveryProducer extends Context.Service<
  RecoveryProducer,
  Effect.Success<typeof foreignRecoveryProducer>
>()("directorate/RecoveryProducer") {}
