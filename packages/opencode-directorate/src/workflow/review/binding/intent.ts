import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { ignore } from "../../../platform/error.ts";
import { asSessionId, SessionIdSchema } from "../../../platform/host-id.ts";
import type { SessionId } from "../../../platform/host-id.ts";
import { Records } from "../../../records/records.ts";
import { SealIdSchema } from "../../../seal/seal-id.ts";
import { ReviewScopeSchema } from "../request.ts";
import type { ShipId } from "../ship-link.ts";

// ---------- the pending-binding intent ----------

/**
 * Which change an intent covers: a new review replacing the session's review, a review taken over, or a committed
 * review whose session marker could not be written (`repair`: only the marker is left to do).
 */
const IntentKindSchema = Schema.Literals(["replace", "takeover", "repair"]);

export const isTakeover = Schema.is(IntentKindSchema.pick(["takeover"]));

/** How a committed review is handed to the ship loop: not at all, as a re-check, or as a ship's kickoff review. */
const LinkSchema = Schema.Literals(["none", "recheck", "ship"]);

export const linksRecheck = Schema.is(LinkSchema.pick(["recheck"]));

export const linksShip = Schema.is(LinkSchema.pick(["ship"]));

/**
 * A change in flight that touches two reviews: the session, the review it replaces (and that review's owner then), the
 * review it brings in, how that one is handed to the ship loop, and the Location whose activation wrote it (its
 * `locationKey`; intents written before it was recorded have none). Written before the first record changes, removed
 * once the session's marker and the ship link are settled; a marker that could not be written keeps it (or leaves a
 * `repair` intent) for the session's next Binding to write again.
 */
export class BindingIntent extends Schema.Class<
  BindingIntent,
  { readonly brand: unique symbol }
>("directorate/BindingIntent")({
  kind: IntentKindSchema,
  link: LinkSchema,
  location: Schema.optional(Schema.String),
  priorOwner: Schema.optional(SessionIdSchema),
  priorSeal: Schema.optional(SealIdSchema),
  proposed: SealIdSchema,
  scope: Schema.optional(ReviewScopeSchema),
  session: SessionIdSchema,
  ship: Schema.optional(Schema.String),
  version: Schema.Literal(1),
}) {}

const IntentJson = Schema.fromJsonString(BindingIntent);

const decodeIntent = Schema.decodeUnknownOption(IntentJson);

const encodeIntent = Schema.encodeSync(IntentJson);

/** Where the session's pending-binding intents live: `<StateRoot>/.bindings/`, private to the user. */
export const intents = Effect.gen(function* intents() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { root } = yield* Records;
  const dir = paths.join(root, ".bindings");

  const fileOf = (session: SessionId) =>
    paths.join(dir, `${encodeURIComponent(session)}.json`);

  return {
    /** The sessions an intent is left for, as their intent files name them; an unreadable directory has none. */
    all: fs.readDirectory(dir).pipe(
      Effect.map((names) =>
        names.flatMap((name) =>
          name.endsWith(".json")
            ? Option.toArray(
                asSessionId(decodeURIComponent(name.slice(0, -".json".length)))
              )
            : []
        )
      ),
      Effect.orElseSucceed(() => [])
    ),
    /** Removes the session's intent, if any. */
    clear: (session: SessionId) =>
      fs
        .remove(fileOf(session), { force: true })
        .pipe(ignore(`could not remove the binding intent of ${session}`)),
    /** The session's intent, if one is left; an unreadable one reads as none. */
    load: (session: SessionId) =>
      fs.readFileString(fileOf(session)).pipe(
        Effect.map(decodeIntent),
        Effect.orElseSucceed(() => Option.none<BindingIntent>())
      ),
    /** Writes the session's intent whole: to a private temporary sibling first, renamed over the intent once written. */
    save: (intent: BindingIntent) =>
      Effect.gen(function* save() {
        yield* fs.makeDirectory(dir, { mode: 0o700, recursive: true });

        const tmp = yield* fs.makeTempFileScoped({
          directory: dir,
          prefix: ".intent-",
        });

        yield* fs.writeFileString(tmp, encodeIntent(intent), { mode: 0o600 });
        yield* fs.rename(tmp, fileOf(intent.session));
      }).pipe(Effect.scoped),
  };
});

/** How a new review is handed to the ship loop: every re-check, and a ship's own kickoff review. */
export const linkOf = (recheck: boolean, shipID: ShipId | undefined) => {
  if (recheck) {
    return LinkSchema.make("recheck");
  }

  return LinkSchema.make(shipID ? "ship" : "none");
};
