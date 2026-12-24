import type { Tool } from "@opencode/schema/tool";
import { Effect } from "effect";

import { releasePin } from "./release-pin.ts";

export const openCodeVersion = releasePin.opencode;

/** Directorate tools never call another tool. Make an unsupported call fail visibly. */
export const stubToolContext = {
  progress: () => Effect.void,
  tool: {
    call: (name) =>
      Effect.sync(() => {
        throw new Error(`Unexpected nested tool call to ${name}`);
      }),
  },
} satisfies Pick<Tool.Context, "progress" | "tool">;
