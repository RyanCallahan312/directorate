import { setupEffect } from "@xstate/effect";
import { Duration, Effect, Schema } from "effect";

import { bootLogic } from "#platform/station/boot-effect.ts";
import { eventsLogic } from "#platform/station/events-effect.ts";
import {
  acquireLogic,
  deposeLogic,
  drainLogic,
  guardLogic,
} from "#platform/station/lease-effect.ts";
import { bootRegion } from "#platform/station/machine/boot.ts";
import { leaseRegion } from "#platform/station/machine/lease.ts";
import { tapRegion } from "#platform/station/machine/tap.ts";
import {
  ItemSchema,
  RouteItemSchema,
  standbyWithoutLeaseHolder,
  OutcomeSchema,
  STANDBY_RECHECK,
  StationAddressSchema,
  StationEvents,
  stationStates,
  TAP_BACKOFF,
} from "#platform/station/protocol.ts";
import { routeLogic } from "#platform/station/route-effect.ts";
import { StreamItems } from "#platform/station/stream-items.ts";
import { tapping } from "#platform/station/taps.ts";

const setup = setupEffect({
  actions: {
    openTap: ({ activation, item, location }) =>
      tapping(location, activation).pipe(
        Effect.andThen(StreamItems.use((items) => items.settle(item)))
      ),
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
    route: routeLogic,
  },
  delays: {
    backoff: () => Duration.toMillis(TAP_BACKOFF),
    recheck: () => Duration.toMillis(STANDBY_RECHECK),
  },
  schemas: {
    actions: {
      openTap: { params: RouteItemSchema },
      settle: { params: ItemSchema },
      standby: { params: Schema.Struct({ message: Schema.String }) },
    },
    context: StationAddressSchema,
    events: StationEvents,
    input: StationAddressSchema,
    internalEvents: { SHUTDOWN: Schema.Struct({}) },
  },
  states: stationStates,
});

export type StationSetup = typeof setup;

export const stationMachine = setup.createMachine({
  context: ({ input }) => input,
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
