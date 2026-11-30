import type { RequestId } from "../../reply-channel.ts";
import { isQueued } from "../protocol.ts";
import type { Entry, PumpContext } from "../protocol.ts";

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
