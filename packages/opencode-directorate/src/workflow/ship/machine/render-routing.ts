import type { RequestId } from "../../../platform/platform.ts";
import { JobSchema, RenderedTrigger } from "../logic.ts";
import type { Verdict } from "../logic.ts";
import type { Context, MessageID } from "../protocol.ts";

/**
 * A render's verdict on plan `plan`, left for `progress` to write once it rests; that job answers render `requestId`.
 * While a submission is in flight a render changes nothing but the plan's render: the verdict is dropped, and the render
 * is answered at once. The plan's marker stays inert either way.
 */
export const ruled = (
  context: Context,
  requestId: RequestId,
  plan: typeof MessageID.Type,
  verdict: Verdict
) =>
  context.sending
    ? undefined
    : {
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
      };
