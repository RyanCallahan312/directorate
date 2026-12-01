import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { ignore } from "../../../platform/error.ts";
import { asSessionId, SessionIdSchema } from "../../../platform/host-id.ts";
import type { SessionId } from "../../../platform/host-id.ts";
import { Records } from "../../../records/records.ts";
import { Seal } from "../../../seal/record.ts";
import { SealIdSchema } from "../../../seal/seal-id.ts";
import { ReviewScopeSchema } from "../request.ts";
import { asShipId, ShipIdSchema } from "../ship-link.ts";
import type { ShipId } from "../ship-link.ts";

const IntentKindSchema = Schema.Literals(["replace", "takeover", "repair"]);

const LinkSchema = Schema.Literals(["none", "recheck", "ship"]);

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

export const bindingIntents = Effect.gen(function* bindingIntents() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { root } = yield* Records;
  const dir = paths.join(root, ".bindings");

  const fileOf = (session: SessionId) =>
    paths.join(dir, `${encodeURIComponent(session)}.json`);

  return {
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
    clear: (session: SessionId) =>
      fs
        .remove(fileOf(session), { force: true })
        .pipe(ignore(`could not remove the binding intent of ${session}`)),
    load: (session: SessionId) =>
      fs.readFileString(fileOf(session)).pipe(
        Effect.map(decodeIntent),
        Effect.orElseSucceed(() => Option.none<BindingIntent>())
      ),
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

export class Replacing extends Schema.TaggedClass<
  Replacing,
  { readonly brand: unique symbol }
>()("Replacing", {}) {}

export class TakingOver extends Schema.TaggedClass<
  TakingOver,
  { readonly brand: unique symbol }
>()("TakingOver", {}) {}

export class RepairingMarker extends Schema.TaggedClass<
  RepairingMarker,
  { readonly brand: unique symbol }
>()("RepairingMarker", {}) {}

export const PendingChangeSchema = Schema.Union([
  Replacing,
  TakingOver,
  RepairingMarker,
]).pipe(Schema.toTaggedUnion("_tag"));

export type PendingChange = typeof PendingChangeSchema.Type;

const pendingChanges = Schema.Record(
  IntentKindSchema,
  PendingChangeSchema
).make({
  repair: RepairingMarker.make({}),
  replace: Replacing.make({}),
  takeover: TakingOver.make({}),
});

export const pendingChange = (intent: BindingIntent) =>
  pendingChanges[intent.kind];

export const storedChange = (change: PendingChange) =>
  PendingChangeSchema.match(change, {
    RepairingMarker: () => IntentKindSchema.make("repair"),
    Replacing: () => IntentKindSchema.make("replace"),
    TakingOver: () => IntentKindSchema.make("takeover"),
  });

export class NoShipLink extends Schema.TaggedClass<
  NoShipLink,
  { readonly brand: unique symbol }
>()("NoShipLink", {}) {}

export class RecheckLink extends Schema.TaggedClass<
  RecheckLink,
  { readonly brand: unique symbol }
>()("RecheckLink", {}) {}

export class KickoffLink extends Schema.TaggedClass<
  KickoffLink,
  { readonly brand: unique symbol }
>()("KickoffLink", {}) {}

export const IntentLinkSchema = Schema.Union([
  NoShipLink,
  RecheckLink,
  KickoffLink,
]).pipe(Schema.toTaggedUnion("_tag"));

export type IntentLink = typeof IntentLinkSchema.Type;

const intentLinks = Schema.Record(LinkSchema, IntentLinkSchema).make({
  none: NoShipLink.make({}),
  recheck: RecheckLink.make({}),
  ship: KickoffLink.make({}),
});

export const intentLink = (intent: BindingIntent) => intentLinks[intent.link];

export const storedLink = (link: IntentLink) =>
  IntentLinkSchema.match(link, {
    KickoffLink: () => LinkSchema.make("ship"),
    NoShipLink: () => LinkSchema.make("none"),
    RecheckLink: () => LinkSchema.make("recheck"),
  });

export const reservedLink = (recheck: boolean, shipID: ShipId | undefined) => {
  if (recheck) {
    return RecheckLink.make({});
  }

  return shipID ? KickoffLink.make({}) : NoShipLink.make({});
};

export class NoShipNotice extends Schema.TaggedClass<
  NoShipNotice,
  { readonly brand: unique symbol }
>()("NoShipNotice", {}) {}

export class RecheckNotice extends Schema.TaggedClass<
  RecheckNotice,
  { readonly brand: unique symbol }
>()("RecheckNotice", {}) {}

export class KickoffNotice extends Schema.TaggedClass<
  KickoffNotice,
  { readonly brand: unique symbol }
>()("KickoffNotice", {
  scope: Schema.UndefinedOr(ReviewScopeSchema),
  ship: Schema.UndefinedOr(ShipIdSchema),
}) {}

export const ShipNoticeSchema = Schema.Union([
  NoShipNotice,
  RecheckNotice,
  KickoffNotice,
]).pipe(Schema.toTaggedUnion("_tag"));

export type ShipNotice = typeof ShipNoticeSchema.Type;

export const recoveredNotice = (intent: BindingIntent): ShipNotice =>
  IntentLinkSchema.match(intentLink(intent), {
    KickoffLink: () =>
      KickoffNotice.make({
        scope: intent.scope,
        ship: Option.getOrUndefined(asShipId(intent.ship)),
      }),
    NoShipLink: () => NoShipNotice.make({}),
    RecheckLink: () => RecheckNotice.make({}),
  });

const LiveNoticeInputSchema = Schema.Struct({
  recheck: Schema.Boolean,
  resumed: Schema.Boolean,
  scope: Schema.UndefinedOr(ReviewScopeSchema),
  ship: Schema.UndefinedOr(Schema.String),
});

export const liveNotice = (
  live: typeof LiveNoticeInputSchema.Type
): ShipNotice => {
  if (live.recheck) {
    return RecheckNotice.make({});
  }

  const ship = Option.getOrUndefined(asShipId(live.ship));

  return !live.resumed && ship
    ? KickoffNotice.make({ scope: live.scope, ship })
    : NoShipNotice.make({});
};

export const IntentRecoverySchema = Schema.TaggedUnion({
  DiscardLostTakeover: {},
  KeepPriorCustodyConflict: {},
  RemoveUncommittedProposal: { proposed: SealIdSchema },
  ResumeCommittedBinding: {
    change: Schema.toType(PendingChangeSchema),
    prior: Schema.UndefinedOr(Schema.toType(Seal)),
    seal: Schema.toType(Seal),
  },
});

const takesOver = PendingChangeSchema.isAnyOf(["TakingOver"]);

const RecoveryEvidenceSchema = Schema.Struct({
  prior: Schema.UndefinedOr(Schema.toType(Seal)),
  proposed: Schema.UndefinedOr(Schema.toType(Seal)),
  session: SessionIdSchema,
});

export const decideIntentRecovery = (
  intent: BindingIntent,
  { prior, proposed, session }: typeof RecoveryEvidenceSchema.Type
): typeof IntentRecoverySchema.Type => {
  const change = pendingChange(intent);
  const { cases } = IntentRecoverySchema;

  if (takesOver(change) && (!proposed || proposed.ownerSession !== session)) {
    return cases.DiscardLostTakeover.make({});
  }

  if (!proposed) {
    return cases.RemoveUncommittedProposal.make({ proposed: intent.proposed });
  }

  if (prior && !prior.reportedAt && prior.ownerSession !== intent.priorOwner) {
    return cases.KeepPriorCustodyConflict.make({});
  }

  return cases.ResumeCommittedBinding.make({ change, prior, seal: proposed });
};

export { bindingIntents as intents };
