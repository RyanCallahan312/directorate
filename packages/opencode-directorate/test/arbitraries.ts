import { Arbitrary, DateTime, Schema, Struct } from "effect";
import type { EventFromLogic, InputFrom } from "xstate";

import { Actor } from "../src/agents/agent.ts";
import { ModelRef, PanelSeat, SeatSpecSchema } from "../src/dispatch/seat.ts";
import { LedgerJson } from "../src/ledger/entry.ts";
import { MessageIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import type { pumpMachine } from "../src/platform/mailroom/pump/machine/machine.ts";
import { RequestIdSchema } from "../src/platform/mailroom/reply-channel.ts";
import type { stationMachine } from "../src/platform/station/machine/machine.ts";
import { EpochMillis } from "../src/platform/stored.ts";
import { StoreVersion } from "../src/records/records.ts";
import type { bindingMachine } from "../src/review/binding/machine.ts";
import { SealInputSchema } from "../src/review/binding/protocol.ts";
import type { reviewMachine } from "../src/review/machine/machine.ts";
import { ReviewScopeSchema } from "../src/review/request.ts";
import { Window } from "../src/review/window.ts";
import { SealJson } from "../src/seal/record.ts";
import { LineRef, RepoPath } from "../src/seal/repo-path.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import {
  profileSettings,
  SettingsJson,
  SettingsSchema,
} from "../src/settings/file.ts";

export { machineSchemaRoots } from "./arbitraries/machines.ts";

const token = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,12}$/u));
const segment = Arbitrary.schema(token);
const maybeSegment = Arbitrary.schema(Schema.UndefinedOr(token));

const model = Arbitrary.all({
  model: segment,
  provider: segment,
  submodel: maybeSegment,
}).pipe(
  Arbitrary.map(({ model: name, provider, submodel }) =>
    submodel === undefined
      ? `${provider}/${name}`
      : `${provider}/${name}/${submodel}`
  )
);

export const modelRef = Arbitrary.all({ model, variant: maybeSegment }).pipe(
  Arbitrary.map(({ model: name, variant }) =>
    ModelRef.make(variant === undefined ? name : `${name}#${variant}`)
  )
);

export const seatSpec = Arbitrary.all({ model, variant: maybeSegment }).pipe(
  Arbitrary.map(({ model: name, variant }) =>
    SeatSpecSchema.make(
      variant === undefined ? { model: name } : { model: name, variant }
    )
  )
);

export const seat = seatSpec.pipe(
  Arbitrary.map((spec) => PanelSeat.make(spec))
);

const panelSettings = Arbitrary.all({
  enabled: Arbitrary.schema(Schema.UndefinedOr(Schema.Boolean)),
  models: Arbitrary.array(seatSpec, { maxLength: 5, minLength: 1 }),
});

export const settings = Arbitrary.all({
  named: Arbitrary.schema(Schema.Boolean),
  fields: Arbitrary.schema(
    SettingsSchema.mapFields(
      Struct.omit([
        "panel",
        "default_scope",
        "scopes",
        "profiles",
        "default_profile",
      ])
    )
  ),
  selection: Arbitrary.schema(
    Schema.Struct({
      default_scope: Schema.optionalKey(
        Schema.Union([ReviewScopeSchema, Schema.Literal("draft")])
      ),
    })
  ),
  folder: segment,
  includeUntracked: Arbitrary.schema(Schema.Boolean),
  panel: Arbitrary.schema(Schema.Boolean).pipe(
    Arbitrary.flatMap((set) => (set ? panelSettings : Arbitrary.Constant(null)))
  ),
}).pipe(
  Arbitrary.map(
    ({ fields, panel, selection, folder, includeUntracked, named }) => {
      const scopesFields =
        selection.default_scope === "draft"
          ? {
              scopes: {
                draft: {
                  scope: "unstaged" as const,
                  paths: [folder],
                  exclude: [`${folder}/generated`],
                  includeUntracked,
                },
              },
            }
          : {};

      const panelFields =
        panel === null
          ? {}
          : {
              panel:
                panel.enabled === undefined
                  ? { models: panel.models }
                  : { enabled: panel.enabled, models: panel.models },
            };

      const legacy = SettingsSchema.make({
        ...fields,
        ...selection,
        ...scopesFields,
        ...panelFields,
      });

      return named ? profileSettings(legacy) : legacy;
    }
  )
);

export const panelRequest = Arbitrary.array(modelRef, {
  maxLength: 5,
  minLength: 1,
}).pipe(
  Arbitrary.map((panel_models) => SealInputSchema.make({ panel_models }))
);

const decodeRepoPath = Schema.decodeUnknownSync(RepoPath);
const decodeLineRef = Schema.decodeUnknownSync(LineRef);

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ maximum, minimum })));

export const repoPath = Arbitrary.array(segment, {
  maxLength: 4,
  minLength: 1,
}).pipe(Arbitrary.map((parts) => decodeRepoPath(parts.join("/"))));

export const lineRef = Arbitrary.all({
  length: integer(0, 1000),
  path: repoPath,
  start: integer(1, 100_000),
}).pipe(
  Arbitrary.map(({ length, path, start }) =>
    decodeLineRef(`${path}:${start}-${start + length}`)
  )
);

export const clockMillis = integer(946_684_800_000, 4_102_444_800_000);

export const window = Arbitrary.all({
  at: clockMillis,
  budgetMinutes: Arbitrary.schema(Schema.Finite),
  elapsed: integer(0, 18_000_000),
}).pipe(
  Arbitrary.map(({ at, budgetMinutes, elapsed }) =>
    Window.make({
      budgetMinutes,
      createdAt: DateTime.makeUnsafe(at),
      deadline: DateTime.makeUnsafe(at + elapsed),
    })
  )
);

/** Strings deliberately preserve -0 as raw JSON; JSON.stringify would erase it. */
export const finiteEpochText = [
  "-1.7976931348623157e308",
  "-8640000000000001",
  "-8640000000000000",
  "-1",
  "-0.25",
  "-0",
  "0",
  "0.25",
  "1",
  "8640000000000000",
  "8640000000000001",
  "1.7976931348623157e308",
] as const;

export const ids = {
  message: Arbitrary.schema(MessageIdSchema),
  request: Arbitrary.schema(RequestIdSchema),
  seal: Arbitrary.schema(SealIdSchema),
  session: Arbitrary.schema(SessionIdSchema),
};

/** Public stored roots pair the real codec with a decoded generator. */
export const storedArbitraries = {
  ledger: { arbitrary: Arbitrary.schema(LedgerJson), schema: LedgerJson },
  seal: { arbitrary: Arbitrary.schema(SealJson), schema: SealJson },
  settings: { arbitrary: settings, schema: SettingsJson },
};

type BindingStart = Extract<
  EventFromLogic<typeof bindingMachine>,
  { type: "START" }
>;

/** Names the same session as its actor input; consumers can reuse the request ID for cancellation. */
export const bindingStart = Arbitrary.all({
  request: panelRequest,
  requestId: ids.request,
  session: ids.session,
}).pipe(
  Arbitrary.map(({ request, requestId, session }) => ({
    event: {
      actor: Actor.make({ agent: "build", session }),
      request,
      requestId,
      type: "START",
    } satisfies BindingStart,
    input: { session } satisfies InputFrom<typeof bindingMachine>,
  }))
);

/** Two valid startup modes, with one shared clock and one seal identity per case. */
export const reviewStart = Arbitrary.all({
  clock: clockMillis.pipe(
    Arbitrary.map((value: Parameters<typeof EpochMillis.make>[0]) =>
      EpochMillis.make(value)
    )
  ),
  requestId: ids.request,
  seal: storedArbitraries.seal.arbitrary,
  window,
}).pipe(
  Arbitrary.map(({ clock, requestId, seal, window: heldWindow }) => ({
    capture: {
      at: clock,
      capture: requestId,
      id: seal.id,
      seal: undefined,
      version: undefined,
    } satisfies InputFrom<typeof reviewMachine>,
    held: {
      at: EpochMillis.make(DateTime.toEpochMillis(heldWindow.createdAt)),
      capture: undefined,
      id: seal.id,
      seal: seal.withWindow(heldWindow),
      version: StoreVersion.make({ commit: null, ledger: null, seal: null }),
    } satisfies InputFrom<typeof reviewMachine>,
  }))
);

type PumpEvent = EventFromLogic<typeof pumpMachine>;

type StationEvent = EventFromLogic<typeof stationMachine>;

/** A command's envelope and its caller cancellation carry one request ID. */
export const pumpAsk = ids.request.pipe(
  Arbitrary.map((id) => ({
    cancel: { id, type: "CANCEL" } satisfies Extract<
      PumpEvent,
      { type: "CANCEL" }
    >,
    envelope: { id, kind: "ask", type: "ENVELOPE" } satisfies Extract<
      PumpEvent,
      { type: "ENVELOPE" }
    >,
  }))
);

/** The Station desk allocates one token for opening, then a successor for each gated item. */
export const stationSubscription = Arbitrary.all({
  first: integer(1, 10_000),
  length: integer(1, 4),
}).pipe(
  Arbitrary.map(({ first, length }) => ({
    items: Array.from(
      { length },
      (_, index) =>
        ({
          item: first + index + 1,
          type: "ITEM",
        }) satisfies Extract<StationEvent, { type: "ITEM" }>
    ),
    opened: { item: first, type: "SUBSCRIBED" } satisfies Extract<
      StationEvent,
      { type: "SUBSCRIBED" }
    >,
  }))
);
