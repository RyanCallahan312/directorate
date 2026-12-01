import type { CommandInvocation } from "@opencode/plugin/effect/command";

import type { RequestId } from "../../platform/platform.ts";

export const retainInvocations = () => {
  const invocations = new Map<RequestId, CommandInvocation>();

  return {
    forget: (requestId: RequestId) => {
      invocations.delete(requestId);
    },
    read: (requestId: RequestId) => invocations.get(requestId),
    retain: (requestId: RequestId, body: CommandInvocation) => {
      invocations.set(requestId, body);
    },
  };
};
