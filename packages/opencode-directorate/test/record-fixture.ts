import { Effect } from "effect";

import {
  RecordCommit,
  RecordCreation,
  Records,
  RecordSettlement,
} from "../src/records/records.ts";

/** Direct storage fixture for tests that arrange and inspect durable records. */
export const recordFixture = Effect.gen(function* recordFixture() {
  return {
    ...(yield* Records),
    ...(yield* RecordCommit),
    ...(yield* RecordCreation),
    ...(yield* RecordSettlement),
  };
}).pipe(Effect.withSpan("Directorate.recordFixture"));

export const withRecordFixture = <A, E, R>(
  use: (store: Effect.Success<typeof recordFixture>) => Effect.Effect<A, E, R>
) => recordFixture.pipe(Effect.flatMap(use));
