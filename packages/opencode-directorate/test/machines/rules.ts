import type { AnyStateMachine } from "xstate";

/** A pair the machine never meets, and why: `event` arriving in a configuration `when` matches. */
export interface CannotArrive {
  readonly events: readonly string[];
  readonly when: (configuration: {
    readonly busy: boolean;
    readonly leaves: readonly string[];
  }) => boolean;
  readonly why: string;
}

export interface LiveMachine {
  readonly exported: string;
  readonly name: string;
  readonly machine: AnyStateMachine;
  readonly chart: string;
  readonly excluded: readonly CannotArrive[];
}

/** The Pump offers a command only to an actor that is not busy (Mailroom `ask`, step 2): one that is gets it again. */
export const offeredOnlyIdle = (events: readonly string[]): CannotArrive => ({
  events,
  when: ({ busy }) => busy,
  why: "the Pump offers a command only to an actor that is not busy; meeting one that is, it waits and offers again",
});
