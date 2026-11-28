// A subagent launch's origin is its review's own (the Review actor's `launches`), not one activation's: the subagent
// tool can return to another activation of the process (a reload between its two hooks), which still takes the origin
// once, from the review, and the review lingers until then.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { ConfigProvider, DateTime, Effect, Layer } from "effect";

import { Dispatch } from "../src/feature/dispatch/lifecycle.ts";
import { platformLayer } from "../src/index.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { Host } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { Sessions } from "../src/seal/seal.ts";
import { bureauLayer } from "../src/workflow/review/review.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-launches-"));

after(() => rmSync(stateDir, { force: true, recursive: true }));

const LEAD = SessionIdSchema.make("ses_launches-lead");
const CALL = CallIdSchema.make("call-launches");
const T0 = DateTime.makeUnsafe("2026-08-08T09:00:00.000Z");

/** One activation's bureau over this file's own state directory; launches reach no host domain. */
const activation = () =>
  bureauLayer.pipe(
    // SAFETY: recording and taking launch origins reaches no host domain.
    Layer.provideMerge(
      Layer.succeed(Host, Object.create(null) as Plugin.Context)
    ),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  );

test("a launch heard in one activation is taken once in another, from its review, which lingers until then", () =>
  runPromise(
    Effect.gen(function* acrossActivations() {
      const first = yield* Layer.build(activation());
      const second = yield* Layer.build(activation());
      const id = SealIdSchema.make("directorate-20260808090000-1a0c4e");

      // As the subagent tool's before-hook leaves it: the run saved as launching, then its origin recorded.
      yield* Records.use((store) =>
        store.create(
          id,
          store.saveBoth(
            bareSeal({
              budgetMinutes: 60,
              children: [
                new Dispatch({
                  agent: "directorate_auditor",
                  call: CALL,
                  prompt: "question: q",
                  startedAt: T0,
                  status: "launching",
                }),
              ],
              createdAt: T0,
              deadline: DateTime.add(T0, { minutes: 60 }),
              id,
              ownerSession: LEAD,
            }),
            emptyLedger
          )
        )
      ).pipe(Effect.provide(first));

      yield* Sessions.use((sessions) => sessions.launch(CALL, id, LEAD)).pipe(
        Effect.provide(first)
      );
      assert.equal(
        yield* Sessions.use((sessions) => sessions.lingering(id)).pipe(
          Effect.provide(first)
        ),
        true
      );

      // The subagent tool returns to the other activation.
      const taken = yield* Effect.all(
        [
          Sessions.use((sessions) => sessions.takeOrigin(CALL, LEAD)),
          Sessions.use((sessions) => sessions.takeOrigin(CALL, LEAD)),
        ],
        { concurrency: "unbounded" }
      ).pipe(Effect.provide(second));

      assert.deepEqual(
        taken.filter((origin) => origin !== undefined),
        [id],
        "taken once, from its review"
      );
      assert.equal(
        yield* Sessions.use((sessions) => sessions.lingering(id)).pipe(
          Effect.provide(second)
        ),
        false,
        "the review lingers no longer"
      );
    }).pipe(Effect.scoped)
  ));
