import { RequestIdSchema } from "../../reply-channel.ts";
import type { RequestId } from "../../reply-channel.ts";
import { isQueued } from "../protocol.ts";
import type { Entry, PumpContext, Serving } from "../protocol.ts";

/** A request id nothing carries, named where the machine has no command in hand, which its states rule out. */
const NONE = RequestIdSchema.make("none");

/** The queued entries' ids. */
export const queuedIds = (queue: readonly Entry[]) =>
  queue.flatMap((entry) => (isQueued(entry) ? [entry.id] : []));

/** Whether `id` waits in the queue. */
export const queues = (context: PumpContext, id: RequestId) =>
  context.queue.some((entry) => isQueued(entry) && entry.id === id);

/** `context` without the queued entry `id`. */
export const withoutQueued = (context: PumpContext, id: RequestId) => ({
  ...context,
  queue: context.queue.filter((entry) => !isQueued(entry) || entry.id !== id),
});

/** The command in hand. */
export const servingOf = (context: PumpContext): Serving =>
  context.serving ?? { cancelled: false, id: NONE, offers: 0 };
