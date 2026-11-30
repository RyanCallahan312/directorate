import {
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
import { queues, servingOf, withoutQueued } from "./queue.ts";

/** How often a command is offered to an actor that is busy each time it arrives. */
const OFFER_ATTEMPTS = 3;

// An observer only waits for the actor to run: it is served at once, ahead of any command.
export const live = (setup: PumpSetup) =>
  setup.createStateConfig("live", {
    entry: ({ actions, context, self }, enq) => {
      const watchers = context.queue.flatMap((entry) =>
        isQueued(entry) && isWatch(entry.kind) ? [entry.id] : []
      );

      enq(actions.settle, { ids: watchers, outcome: "delivered", self });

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
            outcome: "delivered",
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
              context: { ...context, flush: close.flush, queue: rest },
              target: "#pump.yielding" as const,
            }),
            Queued: (queued) => {
              if (isWatch(queued.kind)) {
                enq(actions.settle, {
                  ids: [queued.id],
                  outcome: "delivered",
                  self,
                });

                return { context: { ...context, queue: rest } };
              }

              return {
                context: {
                  ...context,
                  queue: rest,
                  serving: { cancelled: false, id: queued.id, offers: 0 },
                },
                target: isTell(queued.kind)
                  ? ("serving.offering" as const)
                  : ("serving.fresh" as const),
              };
            },
            StepDown: () => ({
              context: { ...context, flush: true, queue: rest },
              target: "#pump.yielding" as const,
            }),
          });
        },
      },
      serving: {
        initial: "fresh",
        // A caller that gives up on the entry in hand only marks it: the step running finishes first.
        on: {
          CANCEL: ({ actions, context, event, self }, enq) => {
            if (servingOf(context).id === event.id) {
              return {
                context: {
                  ...context,
                  serving: { ...servingOf(context), cancelled: true },
                },
              };
            }

            if (!queues(context, event.id)) {
              return;
            }

            enq(actions.settle, {
              ids: [event.id],
              outcome: "cancelled",
              self,
            });

            return { context: withoutQueued(context, event.id) };
          },
        },
        states: {
          // Admitted: the answer is raced against the actor stopping. A caller that gives up gets no answer: the
          // actor hears its family's cancel, and its commit in flight still finishes before the next command.
          answering: {
            invoke: {
              input: ({ context }) => ({ id: servingOf(context).id }),
              onDone: ({ actions, context, event, self }, enq) => {
                const { id } = servingOf(context);

                if (event.output) {
                  enq(actions.settle, {
                    ids: [id],
                    outcome: "answered",
                    self,
                  });

                  return { target: "settling" };
                }

                enq(actions.settle, {
                  ids: [id],
                  outcome: "writerStopped",
                  self,
                });

                return {
                  context: { ...context, serving: undefined },
                  target: "#pump.stopping",
                };
              },
              src: "answer",
            },
            on: {
              CANCEL: ({ actions, context, event, self }, enq) => {
                if (servingOf(context).id === event.id) {
                  enq(actions.cancel, { id: event.id, self });
                  enq(actions.settle, {
                    ids: [event.id],
                    outcome: "cancelled",
                    self,
                  });

                  return { target: "settling" };
                }

                if (!queues(context, event.id)) {
                  return;
                }

                enq(actions.settle, {
                  ids: [event.id],
                  outcome: "cancelled",
                  self,
                });

                return { context: withoutQueued(context, event.id) };
              },
            },
          },
          // Adopts an out-of-band change to the stored record before the command runs.
          fresh: {
            invoke: {
              input: ({ context }) => ({ id: servingOf(context).id }),
              onDone: ({ actions, context, event, self }, enq) => {
                const serving = servingOf(context);

                if (isFresh(event.output) && !serving.cancelled) {
                  return { target: "offering" };
                }

                if (isStoppedFresh(event.output)) {
                  enq(actions.settle, {
                    ids: [serving.id],
                    outcome: "rehydrate",
                    self,
                  });

                  return {
                    context: { ...context, serving: undefined },
                    target: "#pump.stopping",
                  };
                }

                enq(actions.settle, {
                  ids: [serving.id],
                  outcome: serving.cancelled ? "cancelled" : "notAdmitted",
                  self,
                });

                return {
                  context: { ...context, serving: undefined },
                  target: "#pump.live.idle",
                };
              },
              src: "fresh",
            },
          },
          // Offers the entry once: an admitted command is answered next, a busy actor is waited for and offered it
          // again (three offers at most), and a stopped one is hydrated again for it, once.
          offering: {
            invoke: {
              input: ({ context }) => ({ id: servingOf(context).id }),
              onDone: ({ actions, context, event, self }, enq) => {
                const serving = servingOf(context);

                if (isAdmitted(event.output)) {
                  if (!serving.cancelled) {
                    return { target: "answering" };
                  }

                  enq(actions.cancel, { id: serving.id, self });
                  enq(actions.settle, {
                    ids: [serving.id],
                    outcome: "cancelled",
                    self,
                  });

                  return { target: "settling" };
                }

                if (isStoppedOffer(event.output)) {
                  enq(actions.settle, {
                    ids: [serving.id],
                    outcome: "rehydrate",
                    self,
                  });

                  return {
                    context: { ...context, serving: undefined },
                    target: "#pump.stopping",
                  };
                }

                if (
                  isBusy(event.output) &&
                  !serving.cancelled &&
                  serving.offers + 1 < OFFER_ATTEMPTS
                ) {
                  return {
                    context: {
                      ...context,
                      serving: { ...serving, offers: serving.offers + 1 },
                    },
                    target: "waiting",
                  };
                }

                const refused = serving.cancelled ? "cancelled" : "notAdmitted";

                enq(actions.settle, {
                  ids: [serving.id],
                  outcome: isTold(event.output) ? "delivered" : refused,
                  self,
                });

                return {
                  context: { ...context, serving: undefined },
                  target: "#pump.live.idle",
                };
              },
              src: "offer",
            },
          },
          // The answer is in: the key's next command waits until the actor is idle again (30 seconds at most).
          settling: {
            invoke: {
              input: () => ({ capped: true }),
              onDone: ({ context }) => ({
                context: { ...context, serving: undefined },
                target: "#pump.live.idle",
              }),
              src: "idle",
            },
          },
          // The actor was busy: it is offered the command again once it is idle; a caller that gave up ends the wait.
          waiting: {
            invoke: {
              input: () => ({ capped: false }),
              onDone: { target: "offering" },
              src: "idle",
            },
            on: {
              CANCEL: ({ actions, context, event, self }, enq) => {
                if (servingOf(context).id === event.id) {
                  enq(actions.settle, {
                    ids: [event.id],
                    outcome: "cancelled",
                    self,
                  });

                  return {
                    context: { ...context, serving: undefined },
                    target: "#pump.live.idle",
                  };
                }

                if (!queues(context, event.id)) {
                  return;
                }

                enq(actions.settle, {
                  ids: [event.id],
                  outcome: "cancelled",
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
