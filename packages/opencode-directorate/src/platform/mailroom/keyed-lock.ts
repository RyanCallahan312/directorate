import { Effect } from "effect";

import { keyedLockOver } from "#platform/permits.ts";
import type { PermitEntry } from "#platform/permits.ts";

const localLock = Effect.sync(() => {
  const keyedLock = new Map<string, PermitEntry>();

  return keyedLockOver(keyedLock);
});

export { localLock as keyedLock };
