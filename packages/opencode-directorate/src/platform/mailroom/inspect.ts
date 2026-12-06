import { Effect } from "effect";

import type { ActivationId } from "#platform/activation-id.ts";

const inspect = {
  deadLetters: 0,
  settled: new Map<ActivationId, () => boolean>(),
};

export const inspection = () => inspect;

export const recordDeadLetter = Effect.sync(() => {
  inspect.deadLetters += 1;
});

export const registerSettled = (epoch: ActivationId, probe: () => boolean) =>
  Effect.sync(() => {
    inspect.settled.set(epoch, probe);
  });

export const unregisterSettled = (epoch: ActivationId) =>
  Effect.sync(() => {
    inspect.settled.delete(epoch);
  });
