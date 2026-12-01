// Where ship state lives: `ship:<sessionID>` in OpenCode plugin storage, which every location shares; a location acts
// only on its own ships. One server holds the state: a ship a previous boot of it drove is this server's to drive.
// Beside it, `ship-attach:<sessionID>` holds an attach in flight: the seal a ship asked its review to stamp, written
// before the ask and removed once the chain holds the seal or the ship gave it up.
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
import { isRunning, planRendered, ShipState, toStored } from "./state.ts";
import { WriteNumberSchema } from "./write-number.ts";

/** An attach in flight: the ship asked the review of `seal` to stamp it, and has not yet added `seal` to its chain. */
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

/** The ship store for this plugin instance, at its host's location. */
export const shipStorage = (host: Plugin.Context) => {
  const location = hostLocationKey(host.location);

  /** Whether this location may act on `state` unasked: its own. */
  const owns = (state: ShipState) => state.location === location;

  /** The session's stored ship, wherever it runs, and whether it is this location's. */
  const load = Effect.fn("Ship.load")(function* load(sessionID: SessionId) {
    const raw = yield* host.storage.get(storageKey(sessionID));

    if (raw === undefined) {
      return { owned: false, ship: undefined };
    }

    const ship = yield* decode(raw);

    return { owned: owns(ship), ship };
  });

  /** The session's stored ship, or none when there is none or it does not decode. */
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

  /** One page of every stored ship, from any location, skipping records that do not decode. */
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

  /** The seal of the session's attach in flight, if one was recorded and still decodes. */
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

/** How long a plugin-storage step may keep a ship's job waiting before its outcome counts as unknown. */
export const STORAGE_DEADLINE = "10 seconds";

/** Plugin storage did not answer in time: the step may still land, so it is never assumed and the next job reads again. */
export class StorageUnanswered extends Schema.TaggedError<
  StorageUnanswered,
  { readonly brand: unique symbol }
>()("StorageUnanswered", { message: Schema.String }) {}

const makeWriter = Effect.gen(function* makeWriter() {
  const host = yield* Host;
  const mailroom = yield* Mailroom;
  const { landed, register } = yield* OutstandingWrites;
  const storage = shipStorage(host);

  /**
   * Each session's write permit, shared by every activation in the process: progress's writes, the render's, and the
   * record's removal take turns on it, so a write that re-checks the stored record under it never lands after a
   * removal, even one an activation handing the ship over is still finishing.
   */
  const locks = yield* processLock("ship");

  /** Records that the ship asks the review of `seal` to stamp it. */
  const intend = (sessionID: SessionId, seal: SealId) =>
    host.storage.set(
      intentKey(sessionID),
      encodeIntent(AttachIntent.make({ seal }))
    );

  /** Removes the session's attach in flight. */
  const settle = (sessionID: SessionId) =>
    host.storage.remove(intentKey(sessionID));

  /** Removes the session's ship record. */
  const drop = (sessionID: SessionId) =>
    host.storage.remove(storageKey(sessionID));

  /** Orders writes: each one's number is higher than every write before it, so a transition adopts only the newest. */
  let written = WriteNumberSchema.make(0);

  const writeRecord = (sessionID: SessionId, ship: ShipState) =>
    host.storage.set(storageKey(sessionID), toStored(ship));

  /**
   * Runs plugin-storage `step` under the session's write permit, on a fiber of the activation's own (Mailroom `detach`),
   * waiting at most `STORAGE_DEADLINE` for it. A step OpenCode holds longer still runs to its end and keeps the permit
   * until then, so no later write of the session lands before it; its caller fails with `StorageUnanswered` and assumes
   * nothing (the next job reads the record again). A reload stops the wait, never the step. The step is tracked as the
   * session's until it ends: the ship's actor, stopping, joins it (`landed`), so its claim, and with it the server lease,
   * goes only once every write it started has landed.
   */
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

  /** Stores `next`, keeping a render the stored record already has; what was written. Run under the write permit. */
  const writeShip = Effect.fnUntraced(function* writeShip(
    sessionID: SessionId,
    next: ShipState
  ) {
    const ship = withRendered(next, yield* storage.peek(sessionID));
    yield* writeRecord(sessionID, ship);
    written = WriteNumberSchema.make(written + 1);

    return { owned: storage.owns(ship), ship, version: written };
  });

  /** Writes `next` under the session's write permit, keeping a render the stored record already has; what was written. */
  const commit = (sessionID: SessionId, next: ShipState) =>
    guarded(sessionID, writeShip(sessionID, next));

  return {
    commit,
    /**
     * Records the render of `base`'s plan if `render`, onto whatever is stored for the same plan (a write by `progress`
     * meanwhile is kept, and a record removed meanwhile stays removed); whether the stored plan is rendered now.
     */
    commitRender: (sessionID: SessionId, base: ShipState, render: boolean) =>
      guarded(
        sessionID,
        Effect.gen(function* rendering() {
          const current = yield* storage.peek(sessionID);
          const { plan } = base;

          const samePlan =
            plan !== undefined &&
            current !== undefined &&
            isRunning(current) &&
            current.plan?.id === plan.id;

          if (!samePlan || !current) {
            return { applied: false };
          }

          if (!render || current.plan?.rendered) {
            return { applied: current.plan?.rendered === true };
          }

          const write = planRendered(current);
          yield* writeRecord(sessionID, write);
          written = WriteNumberSchema.make(written + 1);

          return {
            applied: true,
            committed: {
              owned: storage.owns(write),
              ship: write,
              version: written,
            },
          };
        })
      ),
    /**
     * Removes the ship's record and any attach in flight, under the session's write permit: a render in flight lands
     * first, or not at all.
     */
    drop: (sessionID: SessionId) =>
      guarded(
        sessionID,
        settle(sessionID).pipe(Effect.andThen(drop(sessionID)))
      ),
    landed,
    /** Stores `next`, if there is one, then removes the attach in flight, in one turn of the session's write permit. */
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
