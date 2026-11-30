import { Arbitrary, DateTime, Schema, Struct } from "effect";

import {
  ModelRef,
  Seat,
  SeatSpecSchema,
} from "../src/feature/dispatch/seat.ts";
import { LedgerJson } from "../src/feature/ledger/entry.ts";
import { SettingsJson, SettingsSchema } from "../src/feature/settings/file.ts";
import { MessageIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { RequestIdSchema } from "../src/platform/mailroom.ts";
import { SealJson } from "../src/seal/record.ts";
import { LineRef, RepoPath } from "../src/seal/repo-path.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import {
  BindingIntent,
  SealInputSchema,
} from "../src/workflow/review/binding.ts";
import { Window } from "../src/workflow/review/window.ts";
import { ShipState, StepSchema } from "../src/workflow/ship/state.ts";
import { AttachIntent } from "../src/workflow/ship/storage.ts";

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

export const seat = seatSpec.pipe(Arbitrary.map((spec) => Seat.make(spec)));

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
