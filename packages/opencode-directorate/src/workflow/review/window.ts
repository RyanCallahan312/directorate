import { DateTime, Duration, Effect, Schema } from "effect";

import { EpochMillis, Time } from "../../platform/stored.ts";
import type { Seal } from "../../seal/record.ts";

export const PhaseSchema = Schema.Literals(["normal", "drain", "locked"]);

export type Phase = typeof PhaseSchema.Type;

export const isLocked = Schema.is(PhaseSchema.pick(["locked"]));

export const isDraining = Schema.is(PhaseSchema.pick(["drain"]));

export const isNormal = Schema.is(PhaseSchema.pick(["normal"]));

export const BUDGET_RANGE = { max: 240, min: 2 } as const;

export const BudgetMinutesSchema = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(BUDGET_RANGE.min),
  Schema.isLessThanOrEqualTo(BUDGET_RANGE.max)
);

export const isBudgetMinutes = Schema.is(BudgetMinutesSchema);

export const REVIEW_FILING_GRACE = Duration.minutes(2);

const filingGraceMillis = Duration.toMillis(REVIEW_FILING_GRACE);

export { filingGraceMillis as GRACE_MS };

const TAKEOVER_MIN_MINUTES = 5;

const DRAIN_FRACTION = 0.2;
const MAX_DRAIN_FLOOR_FRACTION = 0.5;
const DRAIN_FLOOR = Duration.minutes(6);

export const PHASE_HEADERS = Schema.Record(PhaseSchema, Schema.String).make({
  drain: "DIRECTORATE // EVACUATION",
  locked: "DIRECTORATE // LOCKDOWN",
  normal: "DIRECTORATE // WINDOW",
});

export const PHASE_STAGES = Schema.Record(PhaseSchema, Schema.String).make({
  drain: "evacuation",
  locked: "lockdown",
  normal: "evacuation",
});

const WindowEndsSchema = Schema.Struct({
  createdAt: Schema.DateTimeUtc,
  deadline: Schema.DateTimeUtc,
});

export const windowCheck = Schema.makeFilter(
  (w: typeof WindowEndsSchema.Type) =>
    !DateTime.isLessThan(w.deadline, w.createdAt) ||
    "deadline must not precede createdAt"
);

export const StoredWindow = Schema.Struct({
  budgetMinutes: Schema.Finite,
  createdAt: Time,
  deadline: Time,
}).check(windowCheck);

export class Window extends Schema.Class<
  Window,
  { readonly brand: unique symbol }
>("directorate/Window")(
  Schema.Struct({
    budgetMinutes: Schema.Finite,
    ...WindowEndsSchema.fields,
  }).check(windowCheck)
) {
  static open(createdAt: DateTime.Utc, minutes: number) {
    return Window.make({
      budgetMinutes: minutes,
      createdAt,
      deadline: DateTime.add(createdAt, { minutes }),
    });
  }

  takeover(now: DateTime.Utc) {
    return Window.open(
      now,
      Math.max(TAKEOVER_MIN_MINUTES, Math.round(this.budgetMinutes / 2))
    );
  }

  get drainsAt() {
    const end = DateTime.toEpochMillis(this.deadline);
    const total = Math.max(1, end - DateTime.toEpochMillis(this.createdAt));

    const drainSpanMillis = Math.max(
      DRAIN_FRACTION * total,
      Math.min(Duration.toMillis(DRAIN_FLOOR), MAX_DRAIN_FLOOR_FRACTION * total)
    );

    return EpochMillis.make(end - drainSpanMillis);
  }

  get filingStartsAt() {
    return EpochMillis.make(
      DateTime.toEpochMillis(this.deadline) + filingGraceMillis
    );
  }

  filingGraceElapsed(at: typeof EpochMillis.Type) {
    return at >= this.filingStartsAt;
  }

  phaseAt(now: DateTime.Utc) {
    const at = DateTime.toEpochMillis(now);

    if (at >= DateTime.toEpochMillis(this.deadline)) {
      return "locked";
    }

    return at >= this.drainsAt ? "drain" : "normal";
  }

  minutesLeftAt(now: DateTime.Utc) {
    return Math.max(
      0,
      Math.round(
        (DateTime.toEpochMillis(this.deadline) - DateTime.toEpochMillis(now)) /
          6000
      ) / 10
    );
  }
}

export const restarted = (seal: Seal, window: Window) =>
  seal.withWindow(window);

const BudgetSchema = Schema.Struct({
  minutesLeft: Schema.Finite,
  phase: PhaseSchema,
});

export const budget = Effect.fnUntraced(function* budget(window: Window) {
  const now = yield* DateTime.now;

  return BudgetSchema.make({
    minutesLeft: window.minutesLeftAt(now),
    phase: window.phaseAt(now),
  });
});
