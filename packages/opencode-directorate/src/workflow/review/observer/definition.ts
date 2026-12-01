import { createEffectLogic } from "@xstate/effect";
import { Context, Duration, Schema } from "effect";
import type { Effect } from "effect";

import { ClaimHolder } from "../../../platform/platform.ts";

export const RemoteInputSchema = Schema.Struct({
  holder: Schema.toType(ClaimHolder),
});

export const ObserverStates = {
  adopting: {},
  ended: { id: "observer.ended" satisfies "observer.ended", schemas: {} },
  following: {
    states: {
      local: {},
      remote: {
        schemas: { input: RemoteInputSchema },
      },
    },
  },
  locating: {
    id: "observer.locating" satisfies "observer.locating",
    schemas: {},
  },
  opening: {},
  unheld: {},
};

export const LocatedSchema = Schema.TaggedUnion({
  Local: {},
  Remote: RemoteInputSchema.fields,
  Unheld: {},
});

const StretchSchema = Schema.Literals(["moved", "over"]);

export const isOver = Schema.is(StretchSchema.pick(["over"]));

export const UNHELD_GRACE = Duration.seconds(1);

const observerDesk = (
  locate: Effect.Effect<typeof LocatedSchema.Type>,
  local: Effect.Effect<typeof StretchSchema.Type>,
  remote: (holder: ClaimHolder) => Effect.Effect<typeof StretchSchema.Type>,
  adopt: Effect.Effect<typeof StretchSchema.Type>,
  announced: Effect.Effect<void>,
  end: Effect.Effect<void>
) => ({ adopt, announced, end, local, locate, remote });

export class ObserverDesk extends Context.Service<
  ObserverDesk,
  ReturnType<typeof observerDesk>
>()("directorate/ObserverDesk") {}

export const observerDeskOf = (...parts: Parameters<typeof observerDesk>) =>
  ObserverDesk.of(observerDesk(...parts));

export const locateLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.locate),
  schemas: { output: LocatedSchema },
});

export const localLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.local),
  schemas: { output: StretchSchema },
});

export const remoteLogic = createEffectLogic({
  effect: ({ input }) => ObserverDesk.use((desk) => desk.remote(input.holder)),
  schemas: {
    input: RemoteInputSchema,
    output: StretchSchema,
  },
});

export const adoptLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.adopt),
  schemas: { output: StretchSchema },
});

export const announcedLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.announced),
  schemas: { output: Schema.Void },
});
