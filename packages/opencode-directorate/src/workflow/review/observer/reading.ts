import type { SealId } from "../../../seal/seal-id.ts";

export const reviewReading = () => {
  const reading = new Set<SealId>();

  return {
    add: (id: SealId) => reading.add(id),
    delete: (id: SealId) => reading.delete(id),
  };
};
