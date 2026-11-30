import type { RequestId } from "../../reply-channel.ts";
import { isQueued } from "../protocol.ts";
import type { Entry, PumpContext } from "../protocol.ts";

export const queuedIds = (queue: readonly Entry[]) =>
  queue.flatMap((entry) => (isQueued(entry) ? [entry.id] : []));

export const queues = (context: PumpContext, id: RequestId) =>
  context.queue.some((entry) => isQueued(entry) && entry.id === id);

export const withoutQueued = (context: PumpContext, id: RequestId) => ({
  ...context,
  queue: context.queue.filter((entry) => !isQueued(entry) || entry.id !== id),
});
