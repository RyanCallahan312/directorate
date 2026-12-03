import { Arbitrary, DateTime, Schema, Struct } from "effect";
import type { EventFromLogic, InputFrom } from "xstate";

import { Actor } from "../src/feature/agents/agent.ts";
import {
  ModelRef,
  PanelSeat,
  SeatSpecSchema,
} from "../src/feature/dispatch/seat.ts";
import { LedgerJson } from "../src/feature/ledger/entry.ts";
import { SettingsJson, SettingsSchema } from "../src/feature/settings/file.ts";
import { bindingClaim } from "../src/platform/claims.ts";
import { MessageIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import type { pumpMachine } from "../src/platform/pump/machine/machine.ts";
import { RequestIdSchema } from "../src/platform/reply-channel.ts";
import type { stationMachine } from "../src/platform/station/machine/machine.ts";
import { EpochMillis } from "../src/platform/stored.ts";
import { StoreVersion } from "../src/records/records.ts";
import { SealJson } from "../src/seal/record.ts";
import { LineRef, RepoPath } from "../src/seal/repo-path.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { SealInputSchema } from "../src/workflow/review/binding.ts";
import { BindingIntent } from "../src/workflow/review/binding/intent.ts";
import type { bindingMachine } from "../src/workflow/review/binding/machine/machine.ts";
import type { reviewMachine } from "../src/workflow/review/machine/machine.ts";
import {
  ForeignOutcomeSchema,
  ForeignTurnSchema,
  ReviewRecoveryTurnSchema,
  TransactedSchema,
} from "../src/workflow/review/protocol.ts";
import { Window } from "../src/workflow/review/window.ts";
import { InboxKindSchema } from "../src/workflow/ship/handoff.ts";
import {
  DeletedTrigger,
  EnqueuedTrigger,
  IdleTrigger,
  JobSchema,
  MovedTrigger,
  SettledTrigger,
  TerminalTrigger,
} from "../src/workflow/ship/job.ts";
import { HandoverSchema } from "../src/workflow/ship/protocol.ts";
import { ShipState, StepSchema } from "../src/workflow/ship/state.ts";
import { AttachIntent } from "../src/workflow/ship/storage.ts";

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
  fields: Arbitrary.schema(SettingsSchema.mapFields(Struct.omit(["panel"]))),
  panel: Arbitrary.schema(Schema.Boolean).pipe(
    Arbitrary.flatMap((set) => (set ? panelSettings : Arbitrary.Constant(null)))
  ),
}).pipe(
  Arbitrary.map(({ fields, panel }) =>
    SettingsSchema.make(
      panel === null
        ? fields
        : {
            ...fields,
            panel:
              panel.enabled === undefined
                ? { models: panel.models }
                : { enabled: panel.enabled, models: panel.models },
          }
    )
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

export const shipStep = Arbitrary.schema(StepSchema);

/** Only triggers produced with kind `hook` can survive the Ship's process handover. */
const hookTrigger = Arbitrary.schema(
  Schema.Union([DeletedTrigger, MovedTrigger, TerminalTrigger])
);

export const shipHandover = Arbitrary.all({
  at: clockMillis,
  child: ids.session,
  delivered: Arbitrary.schema(Schema.Boolean),
  id: ids.message,
  kind: Arbitrary.schema(InboxKindSchema),
  tail: Arbitrary.array(hookTrigger, { maxLength: 3 }),
}).pipe(
  Arbitrary.map(({ at, child, delivered, id, kind, tail }) =>
    HandoverSchema.make({
      inbox: [
        IdleTrigger.make({ seen: { [child]: EpochMillis.make(at) } }),
        EnqueuedTrigger.make({ id, kind }),
        SettledTrigger.make({ at: EpochMillis.make(at + 1), delivered, id }),
        ...tail,
      ].map((trigger) =>
        JobSchema.make({
          inquired: false,
          kind: "hook",
          label: "Ship hook",
          trigger,
        })
      ),
      kinds: { [id]: kind },
    })
  )
);

/** Public stored roots pair the real codec with a decoded generator. Ship storage writes a JSON value, not text. */
export const storedArbitraries = {
  attachIntent: {
    arbitrary: Arbitrary.schema(AttachIntent),
    schema: AttachIntent,
  },
  bindingIntent: {
    arbitrary: Arbitrary.schema(BindingIntent),
    schema: Schema.fromJsonString(BindingIntent),
  },
  ledger: { arbitrary: Arbitrary.schema(LedgerJson), schema: LedgerJson },
  seal: { arbitrary: Arbitrary.schema(SealJson), schema: SealJson },
  settings: { arbitrary: settings, schema: SettingsJson },
  ship: { arbitrary: Arbitrary.schema(ShipState), schema: ShipState },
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
  clock: clockMillis.pipe(Arbitrary.map(EpochMillis.make)),
  epoch: segment,
  requestId: ids.request,
  seal: storedArbitraries.seal.arbitrary,
  window,
}).pipe(
  Arbitrary.map(({ clock, epoch, requestId, seal, window: heldWindow }) => ({
    capture: {
      at: clock,
      capture: requestId,
      holder: RequestIdSchema.make(`${epoch}:recovery-holder:1`),
      id: seal.id,
      loadedAt: clock,
      owed: false,
      quiet: false,
      seal: undefined,
      version: undefined,
    } satisfies InputFrom<typeof reviewMachine>,
    held: {
      at: EpochMillis.make(DateTime.toEpochMillis(heldWindow.createdAt)),
      capture: undefined,
      holder: RequestIdSchema.make(`${epoch}:recovery-holder:2`),
      id: seal.id,
      loadedAt: clock,
      owed: false,
      quiet: false,
      seal: seal.withWindow(heldWindow),
      version: StoreVersion.make({ commit: null, ledger: null, seal: null }),
    } satisfies InputFrom<typeof reviewMachine>,
  }))
);

export const reviewRecoveryTurn = Arbitrary.schema(
  ReviewRecoveryTurnSchema.check(Schema.isGreaterThan(0))
);

const reviewForeign = Arbitrary.all({
  held: reviewStart.pipe(Arbitrary.map(({ held }) => held)),
  id: ids.seal,
  turn: reviewRecoveryTurn,
  version: Arbitrary.schema(StoreVersion),
}).pipe(Arbitrary.filter(({ held, id }) => id !== held.seal.id));

export const reviewForeignTurn = reviewForeign.pipe(
  Arbitrary.map(({ held, id, turn, version }) =>
    ForeignTurnSchema.make({
      holder: held.holder,
      id,
      seal: held.seal,
      turn,
      version,
    })
  )
);

export const reviewForeignOutcome = Arbitrary.all({
  reserved: reviewForeign,
  result: Arbitrary.schema(
    Schema.Literals(["failed", "version-only", "revised"])
  ),
}).pipe(
  Arbitrary.map(({ reserved: { held, turn, version }, result }) =>
    ForeignOutcomeSchema.make({
      holder: held.holder,
      result:
        result === "failed"
          ? undefined
          : TransactedSchema.make({
              at: held.at,
              outcome: result === "revised" ? "revised" : "unchanged",
              seal: result === "revised" ? held.seal : undefined,
              version: held.version,
            }),
      turn,
      version,
    })
  )
);

type PumpEvent = EventFromLogic<typeof pumpMachine>;

type StationEvent = EventFromLogic<typeof stationMachine>;

/** A command's envelope and its caller cancellation carry one request ID. */
export const pumpAsk = Arbitrary.all({
  holder: segment,
  id: ids.request,
  session: ids.session,
}).pipe(
  Arbitrary.map(({ holder, id, session }) => ({
    cancel: { id, type: "CANCEL" } satisfies Extract<
      PumpEvent,
      { type: "CANCEL" }
    >,
    envelope: { id, kind: "ask", type: "ENVELOPE" } satisfies Extract<
      PumpEvent,
      { type: "ENVELOPE" }
    >,
    input: { claim: bindingClaim(session), holder } satisfies InputFrom<
      typeof pumpMachine
    >,
    session,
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
