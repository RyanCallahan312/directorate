import assert from "node:assert/strict";

import { createEffectLogic } from "@xstate/effect";
import { Effect, Option, Schema } from "effect";
import { types } from "xstate";
import type { InputFrom } from "xstate";

import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import { HostSessionSchema, Traced } from "../../src/workflow/ship/handoff.ts";
import type {
  attached,
  attribution,
  blocked,
  checkpointed,
  classified,
  committed,
  confirmed,
  decided,
  inquired,
  JobSchema,
  linked,
  probed,
  promoted,
  recovery,
  renderCommitted,
  replanned,
  submitted,
} from "../../src/workflow/ship/logic.ts";
import {
  RenderReplySchema,
  SubmitDecision,
} from "../../src/workflow/ship/logic.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import {
  HandoverSchema,
  JobInputSchema,
  LoadOutputSchema,
  WriteNumberSchema,
} from "../../src/workflow/ship/protocol.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import {
  delivered,
  enqueued,
  paused,
  PlanSchema,
  planned,
  planRendered,
  ReviewStep,
  ShipState,
  started,
} from "../../src/workflow/ship/state.ts";
import { bareSeal } from "../fixtures.ts";

export const shipRun = {
  boot: BootIdSchema.make("routing"),
  location: "/routing",
  pid: 1,
};

export const shipSession = SessionIdSchema.make("ses_ship_route");
export const shipChild = SessionIdSchema.make("ses_ship_child");
export const marker = MessageIdSchema.make("msg_ship_marker");
export const origin = MessageIdSchema.make("msg_ship_origin");
export const foreign = MessageIdSchema.make("msg_foreign_input");
export const sealId = bareSeal({}).id;

export const freshShip = started({
  ...shipRun,
  id: ShipIdSchema.make("4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
  request: "",
  startedAt: EpochMillis.make(0),
  step: ReviewStep.make({}),
});

export const active = delivered(
  enqueued(freshShip, { id: origin }, false),
  origin,
  EpochMillis.make(1000)
);

export const waiting = enqueued(
  active,
  { continuation: true, id: marker },
  false
);

export const withPlan = planned(
  waiting,
  PlanSchema.make({
    id: marker,
    origin,
    rendered: false,
    text: "Continue the routing review.",
  })
);

export const shipInput = (ship: ShipState | undefined, attaching = false) => {
  const input = {
    attaching,
    handed: HandoverSchema.make({ inbox: [], kinds: {} }),
    owed: false,
    owned: ship !== undefined && ship.location === shipRun.location,
    run: shipRun,
    sessionID: shipSession,
  };

  return ship === undefined ? input : { ...input, ship };
};

interface Scenario {
  readonly ship?: ShipState;
  readonly attaching?: boolean;
  readonly load?: "hang" | "defect";
  readonly writeGate?: Effect.Effect<true>;
}

export const setupShip = (scenario: Scenario) => {
  let stored = scenario.ship;
  let version = WriteNumberSchema.make(0);
  const replies = new Map<string, string>();
  const renders = new Map<string, typeof RenderReplySchema.Type>();
  const writes: ShipState[] = [];

  const reply = (job: typeof JobSchema.Type, outcome: string) =>
    Effect.sync(() => {
      if (job.requestId) {
        assert.equal(
          replies.has(job.requestId),
          false,
          `duplicate reply to ${job.requestId}`
        );
        replies.set(job.requestId, outcome);
      }
    });

  const store = (write: ShipState) =>
    Effect.sync(() => {
      assert.ok(Schema.is(Schema.toType(ShipState))(write));
      stored = write;
      writes.push(write);
      version = WriteNumberSchema.make(version + 1);

      return Option.some({ owned: true, ship: write, version });
    });

  const machine = shipMachine.provide({
    actions: {
      abort: ({ job }) => reply(job, "defect"),
      done: ({ job }) => reply(job, "done"),
      refuse: ({ job, refusal }) => reply(job, refusal.message),
      supersede: ({ job }) => reply(job, "session deleted"),
      unrendered: ({ requestId }) =>
        Effect.sync(() => {
          assert.equal(renders.has(requestId), false);
        }),
    },
    actors: {
      attached: createEffectLogic({
        effect: ({ input }) => Effect.succeed({ failure: undefined, input }),
        schemas: { input: types<InputFrom<typeof attached>>() },
      }),
      attribution: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({
            input,
            value: Option.some({
              proof: Traced.make({ origin, reason: "Superseded." }),
              written: undefined,
            }),
          }),
        schemas: { input: types<InputFrom<typeof attribution>>() },
      }),
      blocked: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({ input, value: Option.some("busy" as const) }),
        schemas: { input: types<InputFrom<typeof blocked>>() },
      }),
      checkpointed: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({ input, value: Option.some(false) }),
        schemas: { input: types<InputFrom<typeof checkpointed>>() },
      }),
      classified: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({ input, value: Option.some("user" as const) }),
        schemas: { input: types<InputFrom<typeof classified>>() },
      }),
      committed: createEffectLogic({
        effect: ({ input }) =>
          (scenario.writeGate ?? Effect.succeed(true as const)).pipe(
            Effect.andThen(store(input.write)),
            Effect.tap(() =>
              input.answer ? reply(input.job, "committed") : Effect.void
            )
          ),
        schemas: { input: types<InputFrom<typeof committed>>() },
      }),
      confirmed: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({
            input,
            value: Option.some({ seen: true, superseded: undefined }),
          }),
        schemas: { input: types<InputFrom<typeof confirmed>>() },
      }),
      decided: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({
            input,
            value: SubmitDecision.make({
              id: marker,
              intent: paused(waiting, "Pending submission."),
              manual: true,
              submitted: waiting,
              text: "Start the routing review.",
            }),
          }),
        schemas: { input: types<InputFrom<typeof decided>>() },
      }),
      dropped: createEffectLogic({
        effect: ({ input }) => reply(input.job, "deleted"),
        schemas: { input: JobInputSchema, output: Schema.Void },
      }),
      inquired: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({ input, value: Option.some(false) }),
        schemas: { input: types<InputFrom<typeof inquired>>() },
      }),
      linked: createEffectLogic({
        effect: ({ input }) =>
          (input.write === undefined
            ? Effect.succeedNone
            : store(input.write)
          ).pipe(Effect.tap(() => reply(input.job, "linked"))),
        schemas: { input: types<InputFrom<typeof linked>>() },
      }),
      load: createEffectLogic({
        effect: Effect.suspend(() => {
          if (scenario.load === "hang") {
            return Effect.never;
          }

          if (scenario.load === "defect") {
            return Effect.die(new Error("isolated load defect"));
          }

          return Effect.succeedSome({
            attaching: scenario.attaching ? sealId : undefined,
            now: EpochMillis.make(60_000),
            owned: stored !== undefined && stored.location === shipRun.location,
            session: undefined,
            ship: stored,
          });
        }),
        schemas: { input: JobInputSchema, output: LoadOutputSchema },
      }),
      probed: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({
            input,
            value: Option.some({
              ...HostSessionSchema.make({ idle: true, relocated: false }),
              settledAt: EpochMillis.make(1000),
            }),
          }),
        schemas: { input: types<InputFrom<typeof probed>>() },
      }),
      promoted: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({
            input,
            value: Option.some(
              stored?.plan
                ? {
                    base: stored,
                    hidden: false,
                    promoted: true,
                    superseded: undefined,
                  }
                : undefined
            ),
          }),
        schemas: { input: types<InputFrom<typeof promoted>>() },
      }),
      recovery: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({
            input,
            value: Option.some({
              proof: Traced.make({ origin }),
              written: undefined,
            }),
          }),
        schemas: { input: types<InputFrom<typeof recovery>>() },
      }),
      renderCommitted: createEffectLogic({
        effect: ({ input }) =>
          store(planRendered(input.base)).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                const id = input.base.plan?.id;
                assert.ok(id);
                assert.notEqual(input.text, undefined);

                if (input.text === undefined) {
                  return;
                }

                renders.set(
                  input.requestId,
                  RenderReplySchema.make({ id, text: input.text })
                );
              })
            )
          ),
        schemas: { input: types<InputFrom<typeof renderCommitted>>() },
      }),
      repaired: createEffectLogic({
        effect: Effect.never,
        schemas: { input: types<unknown>() },
      }),
      replanned: createEffectLogic({
        effect: ({ input }) =>
          Effect.succeed({ input, value: Option.some(true) }),
        schemas: { input: types<InputFrom<typeof replanned>>() },
      }),
      submitted: createEffectLogic({
        effect: ({ input }) =>
          store(input.submitted).pipe(
            Effect.tap(() => reply(input.job, "submitted"))
          ),
        schemas: { input: types<InputFrom<typeof submitted>>() },
      }),
    },
  });

  return { machine, renders, replies, writes };
};
