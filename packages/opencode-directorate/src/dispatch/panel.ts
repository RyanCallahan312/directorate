import { Schema } from "effect";

import { SeatAgent } from "#agents/agent.ts";
import {
  DispatchStatusSchema,
  isCompleted,
  isOutstanding,
} from "#dispatch/run.ts";
import type { Dispatch } from "#dispatch/run.ts";
import type { Seal } from "#seal/record.ts";

const SeatStatusSchema = Schema.Literals([
  ...DispatchStatusSchema.literals,
  "partial",
  "not launched",
]);

type SeatStatus = typeof SeatStatusSchema.Type;

export const isPartialSeat = Schema.is(SeatStatusSchema.pick(["partial"]));

export const isCompletedSeat = Schema.is(SeatStatusSchema.pick(["completed"]));

const seatStatus = (
  done: boolean,
  partial: boolean,
  latest: Dispatch | undefined
): SeatStatus => {
  if (done) {
    return "completed";
  }

  if (partial) {
    return "partial";
  }

  return latest?.status ?? "not launched";
};

export const panelSeats = (seal: Seal) =>
  (seal.panel ?? []).map((model) => {
    const runs = seal.children.filter(
      (c) => SeatAgent.is(c.agent) && c.model === model
    );

    const completed = runs.filter(isCompleted);

    const unread = Math.min(
      seal.regions.length,
      ...completed.map(
        (c) =>
          seal.regions.filter(
            (r) => !c.session || !r.readBy.includes(c.session)
          ).length
      )
    );

    const latest = runs.at(-1);
    const going = latest !== undefined && isOutstanding(latest);
    const done = completed.length > 0 && unread === 0;

    const status = seatStatus(done, completed.length > 0 && !going, latest);

    return {
      missing: !done && !going,
      model,
      runs,
      sessions: new Set(runs.flatMap((c) => (c.session ? [c.session] : []))),
      status,
      unread,
    };
  });

export const missingSeats = (seal: Seal) =>
  seal.regions.length ? panelSeats(seal).filter((s) => s.missing) : [];

export const openSeat = (seal: Seal) => missingSeats(seal)[0]?.model;
