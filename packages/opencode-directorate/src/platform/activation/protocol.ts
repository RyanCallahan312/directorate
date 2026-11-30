import { Schema } from "effect";

const Signal = Schema.Struct({});

export const ActivationContext = Schema.Struct({});

export const ActivationEvents = {
  FENCE: Signal,
  RESUME: Signal,
  SUSPEND: Signal,
};

export const ActivationInternalEvents = { DRAIN_COMPLETE: Signal };

export const DrainOutput = Schema.Void;

export const ActivationStates = {
  drained: {},
  fenced: { id: "activation.fenced", schemas: {} },
  open: { id: "activation.open", schemas: {} },
  standingDown: { states: { remainSuspended: {}, reopen: {} } },
  suspended: { id: "activation.suspended", schemas: {} },
} as const;
