import type { RequestId } from "../../platform/platform.ts";
import type { SealId } from "../../seal/seal-id.ts";

export const pendingCaptures = () => {
  const captureRequests = new Map<SealId, RequestId>();

  const take = (sealId: SealId) => {
    const requestId = captureRequests.get(sealId);
    captureRequests.delete(sealId);

    return requestId;
  };

  return {
    delete: (sealId: SealId) => captureRequests.delete(sealId),
    set: (sealId: SealId, requestId: RequestId) =>
      captureRequests.set(sealId, requestId),
    take,
  };
};
