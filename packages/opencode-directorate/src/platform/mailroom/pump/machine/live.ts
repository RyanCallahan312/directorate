import type { PumpSetup } from "#platform/mailroom/pump/machine/machine.ts";
import {
  Settlement,
  EntrySchema,
  isAdmitted,
  isBusy,
  isFresh,
  isQueued,
  isStoppedFresh,
  isStoppedOffer,
  isTell,
  isTold,
  isWatch,
  Queued,
  queues,
  withoutQueued,
} from "#platform/mailroom/pump/protocol.ts";

const OFFER_ATTEMPTS = 3;

const whileServing = (setup: PumpSetup) =>
  setup.createStateConfig("live.serving.fresh", {
    on: {
      CANCEL: ({ actions, context, event, input, self }, enq) => {
        if (input.id === event.id) {
          return {
            context: {
              ...context,
              cancelled: event.id,
            },
          };
        }

        if (!queues(context, event.id)) {
          return noTransition;
        }

        enq(actions.settle, {
          ids: [event.id],
          outcome: Settlement.Cancelled,
          self,
        });

        return { context: withoutQueued(context, event.id) };
      },
    },
  }).on;

export const live = (setup: PumpSetup) =>
  setup.createStateConfig("live", {
    entry: ({ actions, context, self }, enq) => {
      const watchers = context.queue.flatMap((entry) =>
        isQueued(entry) && isWatch(entry.kind) ? [entry.id] : []
      );

      enq(actions.settle, {
        ids: watchers,
        outcome: Settlement.Delivered,
        self,
      });

      return {
        context: {
          ...context,
          queue: context.queue.filter(
            (entry) => !isQueued(entry) || !isWatch(entry.kind)
          ),
        },
      };
    },
    initial: "idle",
    on: {
      ENVELOPE: ({ actions, context, event, self }, enq) => {
        if (isWatch(event.kind)) {
          enq(actions.settle, {
            ids: [event.id],
            outcome: Settlement.Delivered,
            self,
          });

          return noTransition;
        }

        return {
          context: {
            ...context,
            queue: [
              ...context.queue,
              Queued.make({ id: event.id, kind: event.kind }),
            ],
          },
        };
      },
    },
    states: {
      idle: {
        always: ({ actions, context, self }, enq) => {
          const [head, ...rest] = context.queue;

          if (head === undefined) {
            return noTransition;
          }

          return EntrySchema.match(head, {
            Close: () => ({
              input: { outcome: Settlement.Requeue },
              target: "#pump.stopping" as const,
            }),
            Queued: (queued) => {
              if (isWatch(queued.kind)) {
                enq(actions.settle, {
                  ids: [queued.id],
                  outcome: Settlement.Delivered,
                  self,
                });

                return { context: { ...context, queue: rest } };
              }

              return {
                context: {
                  ...context,
                  cancelled: undefined,
                  offers: 0,
                  queue: rest,
                },
                input: { id: queued.id },
                target: isTell(queued.kind)
                  ? ("serving.offering" as const)
                  : ("serving.fresh" as const),
              };
            },
          });
        },
      },
      serving: {
        initial: "fresh",
        states: {
          answering: {
            invoke: {
              input: ({ input }) => input,
              onDone: ({ actions, event, self }, enq) => {
                const { answered, id } = event.output;

                if (answered) {
                  enq(actions.settle, {
                    ids: [id],
                    outcome: Settlement.Answered,
                    self,
                  });

                  return { input: { id }, target: "settling" };
                }

                enq(actions.settle, {
                  ids: [id],
                  outcome: Settlement.WriterStopped,
                  self,
                });

                return {
                  input: { outcome: Settlement.Requeue },
                  target: "#pump.stopping",
                };
              },
              src: "answer",
            },
            on: {
              CANCEL: ({ actions, context, event, input, self }, enq) => {
                if (input.id === event.id) {
                  const { id } = input;
                  enq(actions.cancel, { id, self });
                  enq(actions.settle, {
                    ids: [event.id],
                    outcome: Settlement.Cancelled,
                    self,
                  });

                  return { input: { id }, target: "settling" };
                }

                if (!queues(context, event.id)) {
                  return noTransition;
                }

                enq(actions.settle, {
                  ids: [event.id],
                  outcome: Settlement.Cancelled,
                  self,
                });

                return { context: withoutQueued(context, event.id) };
              },
            },
          },
          fresh: {
            invoke: {
              input: ({ input }) => input,
              onDone: ({ actions, context, event, self }, enq) => {
                const { id, outcome } = event.output;

                if (isFresh(outcome) && context.cancelled !== id) {
                  return { input: { id }, target: "offering" };
                }

                if (isStoppedFresh(outcome)) {
                  enq(actions.settle, {
                    ids: [id],
                    outcome: Settlement.Rehydrate,
                    self,
                  });

                  return {
                    input: { outcome: Settlement.Requeue },
                    target: "#pump.stopping",
                  };
                }

                enq(actions.settle, {
                  ids: [id],
                  outcome:
                    context.cancelled === id
                      ? Settlement.Cancelled
                      : Settlement.NotAdmitted,
                  self,
                });

                return {
                  target: "#pump.live.idle",
                };
              },
              src: "fresh",
            },
            on: whileServing(setup),
          },
          offering: {
            invoke: {
              input: ({ input }) => input,
              onDone: ({ actions, context, event, self }, enq) => {
                const { id, outcome } = event.output;

                if (isAdmitted(outcome)) {
                  if (context.cancelled !== id) {
                    return { input: { id }, target: "answering" };
                  }

                  enq(actions.cancel, { id, self });
                  enq(actions.settle, {
                    ids: [id],
                    outcome: Settlement.Cancelled,
                    self,
                  });

                  return { input: { id }, target: "settling" };
                }

                if (isStoppedOffer(outcome)) {
                  enq(actions.settle, {
                    ids: [id],
                    outcome: Settlement.Rehydrate,
                    self,
                  });

                  return {
                    input: { outcome: Settlement.Requeue },
                    target: "#pump.stopping",
                  };
                }

                if (
                  isBusy(outcome) &&
                  context.cancelled !== id &&
                  context.offers + 1 < OFFER_ATTEMPTS
                ) {
                  return {
                    context: {
                      ...context,
                      offers: context.offers + 1,
                    },
                    input: { id },
                    target: "waiting",
                  };
                }

                const refused =
                  context.cancelled === id
                    ? Settlement.Cancelled
                    : Settlement.NotAdmitted;

                enq(actions.settle, {
                  ids: [id],
                  outcome: isTold(outcome) ? Settlement.Delivered : refused,
                  self,
                });

                return {
                  target: "#pump.live.idle",
                };
              },
              src: "offer",
            },
            on: whileServing(setup),
          },
          settling: {
            invoke: {
              input: ({ input }) => ({ ...input, capped: true }),
              onDone: () => ({
                target: "#pump.live.idle",
              }),
              src: "idle",
            },
          },
          waiting: {
            invoke: {
              input: ({ input }) => ({ ...input, capped: false }),
              onDone: ({ event }) => ({
                input: event.output,
                target: "offering",
              }),
              src: "idle",
            },
            on: {
              CANCEL: ({ actions, context, event, input, self }, enq) => {
                if (input.id === event.id) {
                  enq(actions.settle, {
                    ids: [event.id],
                    outcome: Settlement.Cancelled,
                    self,
                  });

                  return {
                    target: "#pump.live.idle",
                  };
                }

                if (!queues(context, event.id)) {
                  return noTransition;
                }

                enq(actions.settle, {
                  ids: [event.id],
                  outcome: Settlement.Cancelled,
                  self,
                });

                return { context: withoutQueued(context, event.id) };
              },
            },
          },
        },
        tags: ["busy"],
      },
    },
  });

const noTransition = undefined;
