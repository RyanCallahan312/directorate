// The Review bureau over a host that cannot seed sessions: every launch starts cold and a release has nothing to remove.
import { Effect, Layer } from "effect";

import { PrepSessions } from "../src/dispatch/prep.ts";
import { reviewLayer } from "../src/review/bureau.ts";

export const coldPrep = Layer.succeed(PrepSessions, {
  release: () => Effect.void,
  seed: () => Effect.succeedNone,
  seeds: () => false,
  snapshot: () => Effect.succeedNone,
});

export const coldReviewLayer = reviewLayer.pipe(Layer.provide(coldPrep));
