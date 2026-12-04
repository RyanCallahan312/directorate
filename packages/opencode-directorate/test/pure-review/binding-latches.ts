import { test } from "bun:test";
import assert from "node:assert/strict";

import { Arbitrary, Deferred, Effect, Exit, Schema } from "effect";

import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { activationLatches } from "../../src/workflow/review/binding/cancellation-latches.ts";
import { check } from "../property.ts";

const requests = [
  RequestIdSchema.make("binding-a"),
  RequestIdSchema.make("binding-b"),
] as const;

const schedules = Arbitrary.schema(
  Schema.Array(
    Schema.Struct({
      request: Schema.Literals([0, 1]),
      kind: Schema.Literals(["borrow", "check", "missing", "release", "trip"]),
    })
  ).check(Schema.isMaxLength(8))
);

test("cancellation is isolated by request, survives later borrows, and clears on release", () =>
  Effect.runPromise(
    check(
      schedules,
      (schedule) =>
        Effect.gen(function* checkSchedule() {
          const latches = yield* activationLatches;
          const cancelled = new Set<number>();
          const borrowed = new Map<number, Deferred.Deferred<true>[]>();

          for (const { kind, request } of schedule) {
            const id = requests[request];

            if (kind === "borrow") {
              const current = latches.latch(id);
              assert.equal(
                yield* Deferred.isDone(current),
                cancelled.has(request)
              );
              borrowed.set(request, [
                ...(borrowed.get(request) ?? []),
                current,
              ]);
            } else if (kind === "release") {
              yield* latches.release(id);
              cancelled.delete(request);
              borrowed.delete(request);
            } else if (kind === "trip") {
              yield* latches.trip(id);
              cancelled.add(request);

              for (const latch of borrowed.get(request) ?? []) {
                assert.ok(
                  yield* Deferred.isDone(latch),
                  "existing borrowers see cancellation"
                );
              }
            } else {
              const result = yield* Effect.exit(
                latches.checkCancelled(kind === "check" ? id : undefined)
              );

              assert.equal(
                Exit.isFailure(result),
                kind === "check" && cancelled.has(request)
              );
            }
          }

          return true;
        }),
      { runs: 10_000, seed: 958_651 }
    )
  ));
