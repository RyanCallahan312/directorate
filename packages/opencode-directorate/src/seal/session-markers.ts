import { Effect, Predicate } from "effect";

import { ignore } from "../platform/error.ts";
import type { SessionId } from "../platform/host-id.ts";
import type { Host } from "../platform/platform.ts";
import type { Seal } from "./record.ts";
import { sealIdIn } from "./seal-id.ts";
import type { SealId } from "./seal-id.ts";

const SEAL_ENTRY = "directorate-seal";

export const sessionMarkers = (host: Host["Service"]) => {
  const recordedMarker = Effect.fnUntraced(function* recordedMarker(
    sessionID: SessionId
  ) {
    const entries = yield* host.session.instructions.entry
      .list({ sessionID })
      .pipe(Effect.orElseSucceed(() => []));

    const value = entries.find((e) => e.key === SEAL_ENTRY)?.value;

    return Predicate.isString(value) ? sealIdIn(value) : undefined;
  });

  const putMarker = (sessionID: SessionId, seal: Seal) =>
    host.session.instructions.entry.put({
      key: SEAL_ENTRY,
      sessionID,
      value: `Active Directorate containment seal ${seal.id} (${seal.mode}): ${seal.description}. Pass this seal id to every directorate_* tool and assignment.`,
    });

  const removeMarkerIf = Effect.fnUntraced(function* removeMarkerIf(
    sessionID: SessionId,
    sealId: SealId
  ) {
    if ((yield* recordedMarker(sessionID)) !== sealId) {
      return;
    }

    yield* host.session.instructions.entry
      .remove({ key: SEAL_ENTRY, sessionID })
      .pipe(ignore("could not clear seal instructions"));
  });

  return { putMarker, recordedMarker, removeMarkerIf };
};
