import { setupEffect } from "@xstate/effect";
import { Duration, Effect, Schema } from "effect";

import { bootLogic } from "../boot-effect.ts";
import { eventsLogic } from "../events-effect.ts";
import {
  acquireLogic,
  deposeLogic,
  drainLogic,
  guardLogic,
} from "../lease-effect.ts";
import { markLogic } from "../mark-effect.ts";
import {
  ItemSchema,
  standbyWithoutLeaseHolder,
  OutcomeSchema,
  STANDBY_RECHECK,
  StationAddressSchema,
  StationContextSchema,
  stationStates,
  TAP_BACKOFF,
} from "../protocol.ts";
import { routeLogic } from "../route-effect.ts";
import { StreamItems } from "../stream-items.ts";
import { bootRegion } from "./boot.ts";
import { leaseRegion } from "./lease.ts";
import { tapRegion } from "./tap.ts";

const setup = setupEffect({
  actions: {
    settle: ({ item }) => StreamItems.use((items) => items.settle(item)),
    standby: ({ message }) =>
      Effect.logInfo(`[directorate] this server stands by: ${message}`),
  },
  actors: {
    acquire: acquireLogic,
    boot: bootLogic,
    depose: deposeLogic,
    drain: drainLogic,
    events: eventsLogic,
    guard: guardLogic,
    mark: markLogic,
    route: routeLogic,
  },
  delays: {
    backoff: () => Duration.toMillis(TAP_BACKOFF),
    recheck: () => Duration.toMillis(STANDBY_RECHECK),
  },
  schemas: {
    actions: {
      settle: { params: ItemSchema },
      standby: { params: Schema.Struct({ message: Schema.String }) },
    },
    context: StationContextSchema,
    events: {
      ITEM: ItemSchema,
      SUBSCRIBED: ItemSchema,
    },
    input: StationAddressSchema,
    internalEvents: { SHUTDOWN: Schema.Struct({}) },
  },
  states: stationStates,
});

export type StationSetup = typeof setup;

export const stationMachine = setup.createMachine({
  context: ({ input }) => ({
    ...input,
    subscription: "first",
    window: undefined,
  }),
  id: "station",
  initial: "leasing",
  states: {
    active: {
      on: { SHUTDOWN: { target: "#stationDraining" } },
      states: {
        boot: bootRegion(setup),
        lease: leaseRegion(setup),
        tap: tapRegion(setup),
      },
      type: "parallel",
    },
    closed: { type: "final" },
    deposing: {
      invoke: {
        input: ({ context }) => ({
          activation: context.activation,
          location: context.location,
        }),
        onDone: ({ event }) => ({
          input: { standing: event.output },
          target: "standby",
        }),
        onError: {
          input: { standing: standbyWithoutLeaseHolder },
          target: "standby",
        },
        src: "depose",
      },
      tags: ["busy"],
    },
    draining: {
      invoke: {
        input: ({ context }) => ({
          activation: context.activation,
          location: context.location,
        }),
        onDone: { target: "closed" },
        onError: { target: "closed" },
        src: "drain",
      },
      tags: ["busy"],
    },
    leasing: {
      invoke: {
        onDone: ({ actions, event, self }, enq) =>
          OutcomeSchema.match(event.output, {
            Leased: (granted) =>
              ({
                context: { subscription: "first", window: undefined },
                input: { lease: granted.token },
                target: "#stationHolding",
              }) as const,
            Refused: (refused) => {
              enq(actions.standby, { message: refused.error.message, self });

              return {
                input: { standing: refused },
                target: "standby",
              } as const;
            },
            Unavailable: (failed) => {
              enq(actions.standby, { message: failed.error.message, self });

              return {
                input: { standing: failed },
                target: "standby",
              } as const;
            },
          }),
        src: "acquire",
      },
      tags: ["busy"],
    },
    standby: {
      after: { recheck: { target: "leasing" } },
    },
  },
});
