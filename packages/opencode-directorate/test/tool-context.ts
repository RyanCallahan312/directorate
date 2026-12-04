import type { Tool } from "@opencode/schema/tool";
import { Effect } from "effect";

export const openCodeVersion = "2.4.4";

/** Directorate tools never call another tool. Make an unsupported call fail visibly. */
export const stubToolContext = {
  progress: () => Effect.void,
  tool: {
    call: (name) =>
      Effect.die(new Error(`Unexpected nested tool call to ${name}`)),
  },
} satisfies Pick<Tool.Context, "progress" | "tool">;
