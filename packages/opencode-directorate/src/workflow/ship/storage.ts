// Where ship state lives: `ship:<sessionID>` in OpenCode plugin storage, which every location shares; a location acts
// only on its own ships. One server holds the state: a ship a previous boot of it drove is this server's to drive.
import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Option, Schema } from "effect";

import { asSessionId } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import { locationKey } from "../../platform/platform.ts";
import { ShipState, toStored } from "./state.ts";

const decode = Schema.decodeUnknownEffect(ShipState);
const decodeSnapshot = Schema.decodeUnknownOption(ShipState);
const prefix = "ship:";
const storageKey = (id: SessionId) => `${prefix}${id}`;

/** The ship store for this plugin instance, at its host's location. */
export const shipStorage = (host: Plugin.Context) => {
  const location = locationKey(host.location);

  const write = (sessionID: SessionId, state: ShipState) =>
    host.storage.set(storageKey(sessionID), toStored(state));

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

  /** Removes the session's ship record. */
  const drop = (sessionID: SessionId) =>
    host.storage.remove(storageKey(sessionID));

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

  return { drop, load, location, owns, peek, scan, write };
};
