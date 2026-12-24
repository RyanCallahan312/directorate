import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Effect } from "effect";

import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { reviewSessionMarkers } from "../../src/review/session-ports.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

test("closing releases the seal's hints and clears only its own marker, including after Binding registers", async () => {
  await runPromise(
    Effect.gen(function* closeMarker() {
      const owner = SessionIdSchema.make("ses_replacement");
      const first = bareSeal({ ownerSession: owner });
      const later = SealIdSchema.make("directorate-20260404090000-abcdef");
      const released: SealId[] = [];
      let marker: SealId | undefined = first.id;

      const compareClear = (session: typeof owner, id: SealId) =>
        Effect.sync(() => {
          assert.equal(session, owner);

          if (marker === id) {
            marker = undefined;
          }
        });

      const markers = yield* reviewSessionMarkers({
        putMarker: () =>
          Effect.sync(() => {
            throw new Error("unused");
          }),
        recordedMarker: () => Effect.sync(() => marker),
        release: (seal) =>
          Effect.sync(() => {
            released.push(seal.id);
          }),
        removeMarkerIf: compareClear,
      });

      yield* markers.close(first);
      assert.equal(yield* markers.recordedMarker(owner), undefined);

      const compared: SealId[] = [];
      yield* markers.clearWith((session, id) =>
        Effect.sync(() => {
          compared.push(id);
        }).pipe(Effect.andThen(compareClear(session, id)))
      );
      marker = later;
      yield* markers.close(first);
      assert.equal(yield* markers.recordedMarker(owner), later);
      assert.deepEqual(compared, [first.id]);
      assert.deepEqual(released, [first.id, first.id]);
    })
  );
});
