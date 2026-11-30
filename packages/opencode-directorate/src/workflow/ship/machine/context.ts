import { Option } from "effect";

import { compacted, noProvenance } from "../evidence.ts";
import { requestFor } from "../handoff.ts";
import { UnplanVerdict, UnqueueVerdict, PauseVerdict } from "../logic.ts";
import type { Verdict } from "../logic.ts";
import { adopt } from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import { ruled } from "./render-routing.ts";

export const contextRegion = (setup: ShipSetup) =>
  setup.createStateConfig("live.context", {
    initial: "idle",
    on: {
      // A request that arrives while another is answered waits its turn.
      RENDER_PLAN: ({ context, event }) => ({
        context: { ...context, renders: [...context.renders, event] },
      }),
    },
    states: {
      /** The marker is rendered only once its plan is checked against the stored ship and the host's history. */
      checking: {
        invoke: {
          input: ({ context, input }) => ({
            entries: input.entries,
            requestId: input.requestId,
            sessionID: context.sessionID,
          }),
          onDone: ({ actions, context, event, self }, enq) => {
            const { input, value } = event.output;
            const { requestId } = input;

            if (Option.isNone(value)) {
              return { target: "idle" };
            }

            const found = value.value;
            const plan = found?.base.plan;

            if (!found || !plan) {
              enq(actions.unrendered, { requestId, self });

              return { target: "idle" };
            }

            const { base } = found;

            /** Leaves `verdict` to `progress`, which answers the render once it is written. */
            const rule = (verdict: Verdict) => {
              const ruling = ruled(context, requestId, plan.id, verdict);

              if (!ruling) {
                enq(actions.unrendered, { requestId, self });
              }

              return {
                context: ruling ?? context,
                target: "idle",
              } as const;
            };

            const request = requestFor(input.entries, plan.id, plan.origin);

            const isPromoted =
              request.listed ||
              base.inbox?.deliveredAt !== undefined ||
              found.promoted;

            // Completed checkpoints come from stored history, not the speculative compaction request.
            if (isPromoted && found.hidden) {
              return rule(UnqueueVerdict.make({ reason: compacted }));
            }

            if (!isPromoted || !request.listed) {
              enq(actions.unrendered, { requestId, self });

              return { target: "idle" };
            }

            const reason = request.originFirst
              ? found.superseded
              : noProvenance;

            if (reason) {
              return rule(PauseVerdict.make({ reason }));
            }

            // A plan that waited out a reload or restart may be for a tree that has since moved.
            if (!plan.rendered && base.boot !== context.run.boot) {
              return {
                input: { base, requestId, userTurn: request.userTurn },
                target: "replanning",
              };
            }

            if (!request.userTurn) {
              enq(actions.unrendered, { requestId, self });

              return { target: "idle" };
            }

            // Rendering proves nothing about the turn; it only marks the plan rendered the first time.
            return {
              input: {
                base,
                render: !plan.rendered,
                requestId,
                text: plan.text,
              },
              target: "committingRender",
            };
          },
          onError: { target: "idle" },
          src: "promoted",
        },
      },
      /** The render's write, if it still applies, then its answer. */
      committingRender: {
        invoke: {
          input: ({ context, input }) => ({
            base: input.base,
            render: input.render,
            requestId: input.requestId,
            sessionID: context.sessionID,
            text: input.text,
          }),
          onDone: ({ context, event }) => ({
            context: adopt(context, Option.getOrUndefined(event.output)),
            target: "idle",
          }),
          onError: { target: "idle" },
          src: "renderCommitted",
        },
      },
      idle: {
        always: ({ context }) => {
          const [next, ...rest] = context.renders;

          return next
            ? {
                context: { ...context, renders: rest },
                input: next,
                target: "checking",
              }
            : undefined;
        },
        on: {
          RENDER_PLAN: ({ event }) => ({
            input: { entries: event.entries, requestId: event.requestId },
            target: "checking",
          }),
        },
      },
      /** A stale plan's marker is left inert, and the settled turn is reassessed. */
      replanning: {
        invoke: {
          input: ({ context, input }) => ({
            base: input.base,
            requestId: input.requestId,
            sessionID: context.sessionID,
            userTurn: input.userTurn,
          }),
          onDone: ({ actions, context, event, self }, enq) => {
            const { input, value } = event.output;
            const { base, requestId } = input;
            const { plan } = base;

            if (Option.isNone(value)) {
              return { target: "idle" };
            }

            if (!plan) {
              enq(actions.unrendered, { requestId, self });

              return { target: "idle" };
            }

            if (!value.value) {
              const ruling = ruled(
                context,
                requestId,
                plan.id,
                UnplanVerdict.make({})
              );

              if (!ruling) {
                enq(actions.unrendered, { requestId, self });
              }

              return { context: ruling ?? context, target: "idle" };
            }

            if (!input.userTurn) {
              enq(actions.unrendered, { requestId, self });

              return { target: "idle" };
            }

            return {
              input: {
                base,
                render: !plan.rendered,
                requestId,
                text: plan.text,
              },
              target: "committingRender",
            };
          },
          onError: { target: "idle" },
          src: "replanned",
        },
      },
    },
  });
