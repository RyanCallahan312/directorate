import { Effect } from "effect";

import type { SealId } from "../../seal/seal-id.ts";
import { ReviewDoor, ShipLink } from "../../seal/seal.ts";
import { shipped } from "./ship-link.ts";
import type { ShipId } from "./ship-link.ts";

export {
  prepareFreshCapture,
  prepareFreshCapture as sealing,
  sealId,
} from "./lifecycle/capture.ts";

export type { CaptureAttempt, Opened } from "./lifecycle/capture.ts";

export { ReviewConflict } from "./lifecycle/evidence.ts";

export {
  prepareRecheckCapture,
  prepareRecheckCapture as rechecking,
  recheckable,
} from "./lifecycle/recheck.ts";

export { refreshed, refreshSeal } from "./lifecycle/refresh.ts";

export const shipStamp = Effect.gen(function* shipStamp() {
  const door = yield* ReviewDoor;

  return (sealID: SealId, shipID: ShipId) =>
    door.mutate(sealID, ShipLink.make({}), ({ seal }) =>
      Effect.succeed(
        seal.ship === undefined
          ? { out: shipID, seal: shipped(seal, shipID) }
          : { out: seal.ship, seal: undefined }
      )
    );
});
