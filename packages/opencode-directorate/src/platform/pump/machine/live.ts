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
} from "../protocol.ts";
import type { PumpSetup } from "./machine.ts";
import { queues, withoutQueued } from "./queue.ts";

/** How often a command is offered to an actor that is busy each time it arrives. */
const OFFER_ATTEMPTS = 3;

const whileServing = (setup: PumpSetup) =>
  setup.createStateConfig("live.serving.fresh", {
    on: {
      CANCEL: ({ actions, context, event, input, self }, enq) => {
        if (input.id === event.id) {
          return {
            context: {
              ...context,
              cancelled: true,
            },
          };
        }

        if (!queues(context, event.id)) {
          return;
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

// An observer only waits for the actor to run: it is served at once, ahead of any command.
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

          return;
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
      // The queue's head decides: a command or a told event is served, an observer is told the actor runs, and a
      // handover or a close stops the Pump; an actor that ended stops it too.
      idle: {
        always: ({ actions, context, self }, enq) => {
          if (context.ended) {
            return { target: "#pump.stopping" };
          }

          const [head, ...rest] = context.queue;

          if (head === undefined) {
            return;
          }

          return EntrySchema.match(head, {
            Close: (close) => ({
              context: { ...context, queue: rest },
              input: { flush: close.flush },
              target: "#pump.yielding" as const,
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
                  cancelled: false,
                  offers: 0,
                  queue: rest,
                },
                input: { id: queued.id },
                target: isTell(queued.kind)
                  ? ("serving.offering" as const)
                  : ("serving.fresh" as const),
              };
            },
            StepDown: () => ({
              context: { ...context, queue: rest },
              input: { flush: true },
              target: "#pump.yielding" as const,
            }),
          });
        },
      },
      serving: {
        initial: "fresh",
        states: {
          // Admitted: the answer is raced against the actor stopping. A caller that gives up gets no answer: the
          // actor hears its family's cancel, and its commit in flight still finishes before the next command.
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
                  return;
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
          // Adopts an out-of-band change to the stored record before the command runs.
          fresh: {
            invoke: {
              input: ({ input }) => input,
              onDone: ({ actions, context, event, self }, enq) => {
                const { id, outcome } = event.output;

                if (isFresh(outcome) && !context.cancelled) {
                  return { input: { id }, target: "offering" };
                }

                if (isStoppedFresh(outcome)) {
                  enq(actions.settle, {
                    ids: [id],
                    outcome: Settlement.Rehydrate,
                    self,
                  });

                  return {
                    target: "#pump.stopping",
                  };
                }

                enq(actions.settle, {
                  ids: [id],
                  outcome: context.cancelled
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
          // Offers the entry once: an admitted command is answered next, a busy actor is waited for and offered it
          // again (three offers at most), and a stopped one is hydrated again for it, once.
          offering: {
            invoke: {
              input: ({ input }) => input,
              onDone: ({ actions, context, event, self }, enq) => {
                const { id, outcome } = event.output;

                if (isAdmitted(outcome)) {
                  if (!context.cancelled) {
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
                    target: "#pump.stopping",
                  };
                }

                if (
                  isBusy(outcome) &&
                  !context.cancelled &&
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

                const refused = context.cancelled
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
          // The answer is in: the key's next command waits until the actor is idle again (30 seconds at most).
          settling: {
            invoke: {
              input: ({ input }) => ({ ...input, capped: true }),
              onDone: () => ({
                target: "#pump.live.idle",
              }),
              src: "idle",
            },
            on: whileServing(setup),
          },
          // The actor was busy: it is offered the command again once it is idle; a caller that gave up ends the wait.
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
                  return;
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
