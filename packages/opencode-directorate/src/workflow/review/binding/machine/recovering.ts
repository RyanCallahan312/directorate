import { BindingRecoveredSchema, BindingWorkSchema } from "../protocol.ts";
import type { BindingSetup } from "./machine.ts";

export const recoveringState = (setup: BindingSetup) =>
  setup.createStateConfig("recovering", {
    invoke: {
      input: ({ context }) => ({ session: context.session }),
      onDone: ({ context, event }) =>
        BindingRecoveredSchema.match(event.output, {
          ClearReportedMarker: ({ sealId }) => ({
            context: { ...context, clears: [...context.clears, sealId] },
            target: "idle" as const,
          }),
          NoPendingBinding: () => ({ target: "idle" as const }),
          RecoveredCommit: (commit) => ({
            context: {
              ...context,
              work: BindingWorkSchema.cases.BeforeMarker.make({ commit }),
            },
            target: "#binding.changing.retirePrior" as const,
          }),
          RetainedIntentConflict: () => ({ target: "conflict" as const }),
        }),
      onError: { target: "idle" },
      src: "recover",
    },
    tags: ["busy"],
  });
