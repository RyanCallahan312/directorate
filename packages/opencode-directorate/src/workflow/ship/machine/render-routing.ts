import type { RequestId } from "../../../platform/platform.ts";
import { JobSchema, RenderedTrigger } from "../job.ts";
import type { Verdict } from "../job.ts";
import type { Context, MessageID } from "../protocol.ts";
import type { Plan, ShipState } from "../state.ts";

export const renderCommitInput = (
  base: ShipState,
  plan: Plan,
  requestId: RequestId
) => ({ base, render: !plan.rendered, requestId, text: plan.text });

export const ruled = (
  context: Context,
  requestId: RequestId,
  plan: typeof MessageID.Type,
  verdict: Verdict
) => ({
  ...context,
  rulings: [
    ...context.rulings,
    JobSchema.make({
      inquired: false,
      kind: "render",
      label: `could not apply a render to the ship in ${context.sessionID}`,
      requestId,
      trigger: RenderedTrigger.make({ plan, verdict }),
    }),
  ],
});
