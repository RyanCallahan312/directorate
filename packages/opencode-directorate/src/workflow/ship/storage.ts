import type { Plugin } from "@opencode/plugin/effect";
import { Context, Effect, Fiber, Layer, Option, Schema } from "effect";

import { asSessionId } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import {
  Host,
  hostLocationKey,
  Mailroom,
  processLock,
} from "../../platform/platform.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { withRendered } from "./handoff.ts";
import { OutstandingWrites } from "./outstanding-writes.ts";
import { isShipRunning, planRendered, ShipState, toStored } from "./state.ts";
import { WriteNumberSchema } from "./write-number.ts";

export class AttachIntent extends Schema.Class<
  AttachIntent,
  { readonly brand: unique symbol }
>("directorate/AttachIntent")({ seal: SealIdSchema }) {}

const decode = Schema.decodeUnknownEffect(ShipState);
const decodeSnapshot = Schema.decodeUnknownOption(ShipState);
const decodeIntent = Schema.decodeUnknownOption(AttachIntent);
const encodeIntent = Schema.encodeSync(AttachIntent);
const prefix = "ship:";
const storageKey = (id: SessionId) => `${prefix}${id}`;
const intentKey = (id: SessionId) => `ship-attach:${id}`;

export const shipStorage = (host: Plugin.Context) => {
  const location = hostLocationKey(host.location);

  const owns = (state: ShipState) => state.location === location;

  const load = Effect.fn("Ship.load")(function* load(sessionID: SessionId) {
    const raw = yield* host.storage.get(storageKey(sessionID));

    if (raw === undefined) {
      return { owned: false, ship: undefined };
    }

    const ship = yield* decode(raw);

    return { owned: owns(ship), ship };
  });

  const peek = (sessionID: SessionId) =>
    host.storage
      .get(storageKey(sessionID))
      .pipe(
        Effect.map((raw) =>
          raw === undefined
            ? undefined
            : Option.getOrUndefined(decodeSnapshot(raw))
        )
      );

  const scan = (after: string | undefined) =>
    host.storage.scan(after ? { after, prefix } : { prefix }).pipe(
      Effect.map((page) => ({
        next: page.next,
        ships: page.entries.flatMap(({ key, value }) =>
          Option.match(
            Option.all({
              sessionID: asSessionId(key.slice(prefix.length)),
              snapshot: decodeSnapshot(value),
            }),
            { onNone: () => [], onSome: (ship) => [ship] }
          )
        ),
      }))
    );

  const intent = (sessionID: SessionId) =>
    host.storage
      .get(intentKey(sessionID))
      .pipe(
        Effect.map((raw) =>
          raw === undefined
            ? Option.none<SealId>()
            : Option.map(decodeIntent(raw), ({ seal }) => seal)
        )
      );

  return { intent, load, location, owns, peek, scan };
};

export class ShipStore extends Context.Service<
  ShipStore,
  ReturnType<typeof shipStorage>
>()("directorate/ShipStore") {
  static readonly layer = Layer.effect(
    ShipStore,
    Host.pipe(Effect.map(shipStorage))
  );
}

export const STORAGE_DEADLINE = "10 seconds";

export class StorageUnanswered extends Schema.TaggedError<
  StorageUnanswered,
  { readonly brand: unique symbol }
>()("StorageUnanswered", { message: Schema.String }) {}

const guardWrites = Effect.gen(function* guardWrites() {
  const mailroom = yield* Mailroom;
  const { landed, register } = yield* OutstandingWrites;
  const locks = yield* processLock("ship");

  const guarded = <A, E>(sessionID: SessionId, step: Effect.Effect<A, E>) =>
    Effect.gen(function* guarding() {
      const complete = yield* register(sessionID);

      const fiber = yield* mailroom.detach(
        locks.withPermit(sessionID, step).pipe(Effect.ensuring(complete()))
      );

      return yield* Fiber.join(fiber).pipe(
        Effect.timeoutOrElse({
          duration: STORAGE_DEADLINE,
          orElse: () =>
            Effect.fail(
              new StorageUnanswered({
                message: `OpenCode's plugin storage did not answer within ${STORAGE_DEADLINE}.`,
              })
            ),
        })
      );
    }).pipe(Effect.uninterruptible);

  return { guarded, landed };
});

const shipRecordWrites = (
  host: Plugin.Context,
  storage: ReturnType<typeof shipStorage>
) => {
  let written = WriteNumberSchema.make(0);

  const writeRecord = Effect.fnUntraced(function* writeRecord(
    sessionID: SessionId,
    ship: ShipState
  ) {
    yield* host.storage.set(storageKey(sessionID), toStored(ship));
    written = WriteNumberSchema.make(written + 1);

    return { owned: storage.owns(ship), ship, version: written };
  });

  const writeShip = Effect.fnUntraced(function* writeShip(
    sessionID: SessionId,
    next: ShipState
  ) {
    const ship = withRendered(next, yield* storage.peek(sessionID));

    return yield* writeRecord(sessionID, ship);
  });

  const renderShip = (sessionID: SessionId, base: ShipState, render: boolean) =>
    Effect.gen(function* rendering() {
      const current = yield* storage.peek(sessionID);
      const { plan } = base;

      const samePlan =
        plan !== undefined &&
        current !== undefined &&
        isShipRunning(current) &&
        current.plan?.id === plan.id;

      if (!samePlan || !current) {
        return { applied: false };
      }

      if (!render || current.plan?.rendered) {
        return { applied: current.plan?.rendered === true };
      }

      const committed = yield* writeRecord(sessionID, planRendered(current));

      return { applied: true, committed };
    });

  return { renderShip, writeShip };
};

const makeWriter = Effect.gen(function* makeWriter() {
  const host = yield* Host;
  const storage = shipStorage(host);
  const { guarded, landed } = yield* guardWrites;
  const { renderShip, writeShip } = shipRecordWrites(host, storage);

  const intend = (sessionID: SessionId, seal: SealId) =>
    host.storage.set(
      intentKey(sessionID),
      encodeIntent(AttachIntent.make({ seal }))
    );

  const settle = (sessionID: SessionId) =>
    host.storage.remove(intentKey(sessionID));

  const drop = (sessionID: SessionId) =>
    host.storage.remove(storageKey(sessionID));

  const commit = (sessionID: SessionId, next: ShipState) =>
    guarded(sessionID, writeShip(sessionID, next));

  return {
    commit,
    commitRender: (sessionID: SessionId, base: ShipState, render: boolean) =>
      guarded(sessionID, renderShip(sessionID, base, render)),
    drop: (sessionID: SessionId) =>
      guarded(
        sessionID,
        settle(sessionID).pipe(Effect.andThen(drop(sessionID)))
      ),
    landed,
    link: (sessionID: SessionId, next: ShipState | undefined) =>
      guarded(
        sessionID,
        Effect.gen(function* linking() {
          const linked = next ? yield* writeShip(sessionID, next) : undefined;
          yield* settle(sessionID);

          return Option.fromNullishOr(linked);
        })
      ),
    recordAttachIntent: (sessionID: SessionId, seal: SealId) =>
      guarded(sessionID, intend(sessionID, seal)),
  };
});

export class ShipWriter extends Context.Service<
  ShipWriter,
  Effect.Success<typeof makeWriter>
>()("directorate/ShipWriter") {
  static readonly layer = Layer.effect(ShipWriter, makeWriter).pipe(
    Layer.provide(OutstandingWrites.layer)
  );
}
