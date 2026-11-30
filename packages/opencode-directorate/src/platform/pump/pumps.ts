import type { ClaimKey } from "../claims.ts";

export const newPumpRegistry = <Handle>() => {
  const pumps = new Map<ClaimKey, Handle>();

  return {
    get: (key: ClaimKey) => pumps.get(key),
    install: (key: ClaimKey, handle: Handle) => {
      pumps.set(key, handle);
    },
    remove: (key: ClaimKey, handle: Handle) => {
      if (pumps.get(key) === handle) {
        pumps.delete(key);
      }
    },
    values: () => [...pumps.values()],
  };
};
