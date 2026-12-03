// Tripwire for the type-level cost of large live machines (plan §7, Phase 0 spike 8): `createEffectActor` infers the
// full service union of a machine with four parallel regions and ten registered Effect actors, and `RequirementsFrom`'s
// depth budget (10) counts nested child machines, not nested states, so a deep state tree needs no `createStateConfig`
// split for its requirements to be inferred.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  createEffectActor,
  createEffectLogic,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import { Context, Effect, Layer, Schema } from "effect";
import type { Scope } from "effect";

import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const StepSchema = Schema.Struct({ n: Schema.Finite });

class Ledger extends Context.Service<
  Ledger,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Ledger") {}

const ledger = createEffectLogic({
  effect: ({ input }) => Ledger.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Diff extends Context.Service<
  Diff,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Diff") {}

const diff = createEffectLogic({
  effect: ({ input }) => Diff.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Coverage extends Context.Service<
  Coverage,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Coverage") {}

const coverage = createEffectLogic({
  effect: ({ input }) => Coverage.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Notes extends Context.Service<
  Notes,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Notes") {}

const notes = createEffectLogic({
  effect: ({ input }) => Notes.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Capture extends Context.Service<
  Capture,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Capture") {}

const capture = createEffectLogic({
  effect: ({ input }) => Capture.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Filing extends Context.Service<
  Filing,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Filing") {}

const filing = createEffectLogic({
  effect: ({ input }) => Filing.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Dispatch extends Context.Service<
  Dispatch,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Dispatch") {}

const dispatch = createEffectLogic({
  effect: ({ input }) => Dispatch.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Wake extends Context.Service<
  Wake,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Wake") {}

const wake = createEffectLogic({
  effect: ({ input }) => Wake.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Settings extends Context.Service<
  Settings,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Settings") {}

const settings = createEffectLogic({
  effect: ({ input }) => Settings.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Exporting extends Context.Service<
  Exporting,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Exporting") {}

const exporting = createEffectLogic({
  effect: ({ input }) => Exporting.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

class Deep extends Context.Service<
  Deep,
  { readonly run: (n: number) => Effect.Effect<number> }
>()("test/big/Deep") {}

const deep = createEffectLogic({
  effect: ({ input }) => Deep.use((s) => s.run(input.n)),
  schemas: { input: StepSchema },
});

// Four parallel regions, 29 states, ten registered Effect actors with distinct services, and one inline invocation
// eleven states deep (deeper than `RequirementsFrom`'s depth budget of 10).
const big = setupEffect({
  actors: {
    capture,
    coverage,
    diff,
    dispatch,
    export: exporting,
    filing,
    ledger,
    notes,
    settings,
    wake,
  },
  schemas: { context: Schema.Struct({ total: Schema.Finite }) },
}).createMachine({
  context: { total: 0 },
  id: "big",
  states: {
    alpha: {
      initial: "ledger",
      states: {
        coverage: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "done",
            }),
            src: "coverage",
          },
        },
        diff: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "coverage",
            }),
            src: "diff",
          },
        },
        done: { type: "final" },
        ledger: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "diff",
            }),
            src: "ledger",
          },
        },
      },
    },
    beta: {
      initial: "notes",
      states: {
        capture: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "filing",
            }),
            src: "capture",
          },
        },
        done: { type: "final" },
        filing: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "done",
            }),
            src: "filing",
          },
        },
        notes: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "capture",
            }),
            src: "notes",
          },
        },
      },
    },
    delta: {
      initial: "wake",
      states: {
        deep: {
          initial: "l2",
          states: {
            l2: {
              initial: "l3",
              states: {
                l3: {
                  initial: "l4",
                  states: {
                    l4: {
                      initial: "l5",
                      states: {
                        l5: {
                          initial: "l6",
                          states: {
                            l6: {
                              initial: "l7",
                              states: {
                                l7: {
                                  initial: "l8",
                                  states: {
                                    l8: {
                                      initial: "l9",
                                      states: {
                                        l9: {
                                          initial: "l10",
                                          states: {
                                            l10: {
                                              initial: "l11",
                                              states: {
                                                l11: {
                                                  invoke: {
                                                    input: ({ context }) => ({
                                                      n: context.total,
                                                    }),
                                                    onDone: {
                                                      target: "#big.delta.done",
                                                    },
                                                    src: deep,
                                                  },
                                                },
                                              },
                                            },
                                          },
                                        },
                                      },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        done: { type: "final" },
        export: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "deep",
            }),
            src: "export",
          },
        },
        wake: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "export",
            }),
            src: "wake",
          },
        },
      },
    },
    gamma: {
      initial: "dispatch",
      states: {
        dispatch: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "settings",
            }),
            src: "dispatch",
          },
        },
        done: { type: "final" },
        settings: {
          invoke: {
            input: ({ context }) => ({ n: context.total }),
            onDone: ({ context, event }) => ({
              context: { ...context, total: context.total + event.output },
              target: "done",
            }),
            src: "settings",
          },
        },
      },
    },
  },
  type: "parallel",
});

/** `true` only when `A` and `B` are the same type, so a missing or extra service fails to compile. */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

type Every =
  | Capture
  | Coverage
  | Deep
  | Diff
  | Dispatch
  | Exporting
  | Filing
  | Ledger
  | Notes
  | Settings
  | Wake;

const hosted = createEffectActor(big);

const inferred: Equals<
  Effect.Services<typeof hosted>,
  Every | Scope.Scope
> = true;

// Every service but the deep one, provided: the deep inline invocation's requirement is all that remains.
const shallow = Layer.mergeAll(
  Layer.succeed(Capture, Capture.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Coverage, Coverage.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Diff, Diff.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Dispatch, Dispatch.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Exporting, Exporting.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Filing, Filing.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Ledger, Ledger.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Notes, Notes.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Settings, Settings.of({ run: () => Effect.succeed(1) })),
  Layer.succeed(Wake, Wake.of({ run: () => Effect.succeed(1) }))
);

const partial = hosted.pipe(Effect.provide(shallow));

const remaining: Equals<
  Effect.Services<typeof partial>,
  Deep | Scope.Scope
> = true;

test("createEffectActor infers every service of a four-region machine with ten actors and an inline invocation eleven states deep", () =>
  runPromise(
    Effect.gen(function* large() {
      assert.ok(inferred);
      assert.ok(remaining);

      const actor = yield* partial;

      const done = yield* waitFor(actor, (s) => s.status === "done", {
        timeout: "5 seconds",
      });

      // Each of the ten registered invocations added 1; the deep inline one only finished `delta`.
      assert.equal(done.context.total, 10);
    }).pipe(
      Effect.scoped,
      Effect.provideService(Deep, Deep.of({ run: () => Effect.succeed(1) }))
    )
  ));
