import { Effect, Match, Schema } from "effect";

import { seatRef } from "../dispatch/seat.ts";
import type { SeatSpec } from "../dispatch/seat.ts";
import { normalizeSettings } from "./file.ts";
import type { Settings } from "./file.ts";
import type { SettingsView } from "./rpc.ts";
import { seatsFallback, unset } from "./wizard-draft.ts";
import type { FlowContext } from "./wizard-draft.ts";
import type { Dialogs } from "./wizard-ports.ts";

/** What can be done to one seat. */
const SeatActionSchema = Schema.Literals(["variant", "up", "remove"]);

type SeatAction = typeof SeatActionSchema.Type;

/** The seats menu's commands besides picking a seat. */
const SeatsCommandSchema = Schema.Literals(["add", "clear"]);

type SeatsCommand = typeof SeatsCommandSchema.Type;

const isAddSeat = Schema.is(SeatsCommandSchema.pick(["add"]));

const isClearSeats = Schema.is(SeatsCommandSchema.pick(["clear"]));

/** The thinking-level menu's choice to use the model's default: the seat is saved with no variant. */
const ModelDefaultSchema = Schema.Literal("(model default)");

const isModelDefault = Schema.is(ModelDefaultSchema);

/** A chat model a Directorate Seat can use, as the settings RPC lists it. */
type Choice = SettingsView["models"][number];

const pickVariant = Effect.fnUntraced(function* pickVariant(
  dialog: Dialogs,
  choice: Choice,
  current?: string
) {
  if (!choice.variants.length) {
    return { model: choice.ref };
  }

  const variant = yield* dialog.select<string>({
    current: current ?? ModelDefaultSchema.literal,
    options: [
      ...choice.variants.map((v) => ({ title: v, value: v })),
      { title: "Model default", value: ModelDefaultSchema.literal },
    ],
    title: `Thinking level · ${choice.ref}`,
  });

  if (variant === undefined) {
    return;
  }

  return isModelDefault(variant)
    ? { model: choice.ref }
    : { model: choice.ref, variant };
});

const addSeat = Effect.fnUntraced(function* addSeat(ctx: FlowContext) {
  const choice = yield* ctx.dialog.select<Choice>({
    options: ctx.now.models.map((m) => ({
      description: m.name,
      group: m.ref.split("/")[0] ?? m.ref,
      title: m.ref,
      value: m,
    })),
    placeholder: "Search models",
    title: "Seat a model on The Directorate",
  });

  return choice ? yield* pickVariant(ctx.dialog, choice) : undefined;
});

const editSeatAt = Effect.fnUntraced(function* editSeatAt(
  ctx: FlowContext,
  seats: readonly SeatSpec[],
  index: number
) {
  const seat = seats[index];

  if (!seat) {
    return seats;
  }

  const action = yield* ctx.dialog.select<SeatAction>({
    options: [
      { title: "Thinking level…", value: "variant" },
      { disabled: index === 0, title: "Move up", value: "up" },
      { title: "Remove", value: "remove" },
    ],
    title: seatRef(seat),
  });

  if (!action) {
    return seats;
  }

  return yield* Match.value(action).pipe(
    Match.when("remove", () =>
      Effect.succeed(seats.filter((_, i) => i !== index))
    ),
    Match.when("up", () => {
      if (index === 0) {
        return Effect.succeed(seats);
      }

      const next = [...seats];
      next.splice(index - 1, 0, ...next.splice(index, 1));

      return Effect.succeed(next);
    }),
    Match.when("variant", () =>
      Effect.gen(function* editVariant() {
        const choice = ctx.now.models.find((m) => m.ref === seat.model);

        if (!choice) {
          yield* ctx.dialog.toast({
            description: `${seat.model} is not an available chat model on this plane; remove it or pick another.`,
            variant: "warning",
          });

          return seats;
        }

        const next = yield* pickVariant(ctx.dialog, choice, seat.variant);

        return next ? seats.map((s, i) => (i === index ? next : s)) : seats;
      })
    ),
    Match.exhaustive
  );
});

export const editSeats = Effect.fnUntraced(function* editSeats(
  ctx: FlowContext,
  draft: Settings
) {
  let seats = draft.panel?.models ?? [];
  let at: number | SeatsCommand | undefined;

  while (true) {
    const pick = yield* ctx.dialog.select<number | SeatsCommand>({
      current: at,
      options: [
        ...seats.map((s, i) => ({
          description: s.variant
            ? `thinking ${s.variant}`
            : "model's default thinking",
          group: "Seats",
          title: s.model,
          value: i,
        })),
        { group: "Change", title: "Add a Seat…", value: "add" as const },
        {
          description: unset(seatsFallback(ctx.base)),
          disabled: !seats.length,
          group: "Change",
          title: "Remove all",
          value: "clear" as const,
        },
      ],
      title: "Directorate Seats (panel models)",
    });

    if (pick === undefined) {
      return normalizeSettings({
        ...draft,
        panel: { ...draft.panel, models: seats },
      });
    }

    at = pick;

    if (isClearSeats(pick)) {
      seats = [];
      continue;
    }

    if (isAddSeat(pick)) {
      const seat = yield* addSeat(ctx);

      seats = seat ? [...seats, seat] : seats;
      continue;
    }

    seats = yield* editSeatAt(ctx, seats, pick);
  }
});
