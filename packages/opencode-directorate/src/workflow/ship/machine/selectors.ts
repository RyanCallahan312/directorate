import { isHookJob, JobSchema } from "../logic.ts";
import type { Context, Handover } from "../protocol.ts";

/**
 * The jobs a ship leaves its next writer as it stops, which that writer takes up as its own: host events and hooks, with
 * no caller. The inbox, and, when the ship was stopped while still reading the stored ship for the job in hand
 * (`unstarted`: nothing of it written yet), that job first.
 */
export const handover = (context: Context, unstarted: boolean): Handover => ({
  inbox: [
    ...(unstarted && context.job !== undefined ? [context.job] : []),
    ...context.inbox,
  ].flatMap((job) =>
    isHookJob(job.kind)
      ? [
          JobSchema.make({
            inquired: job.inquired,
            kind: job.kind,
            label: job.label,
            trigger: job.trigger,
          }),
        ]
      : []
  ),
  kinds: context.kinds,
});
