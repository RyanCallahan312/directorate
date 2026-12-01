import { Option } from "effect";

import { compacted, noProvenance } from "../evidence.ts";
import { requestFor } from "../handoff.ts";
import { UnplanVerdict, UnqueueVerdict, PauseVerdict } from "../job.ts";
import type { Verdict } from "../job.ts";
import { applyCommitted } from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import { ruled } from "./render-routing.ts";
import { isWriterSubmitting } from "./selectors.ts";

export const contextRegion = (setup: ShipSetup) =>
  setup.createStateConfig("live.context", {
    initial: "idle",
    on: {
      RENDER_PLAN: ({ context, event }) => ({
        context: { ...context, renders: [...context.renders, event] },
      }),
    },
    states: {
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

            const rule = (verdict: Verdict) => {
              const ruling = isWriterSubmitting(self)
                ? undefined
                : ruled(context, requestId, plan.id, verdict);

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
            context: applyCommitted(
              context,
              Option.getOrUndefined(event.output)
            ),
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
              const ruling = isWriterSubmitting(self)
                ? undefined
                : ruled(context, requestId, plan.id, UnplanVerdict.make({}));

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
