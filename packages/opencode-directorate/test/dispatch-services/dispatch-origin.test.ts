import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { DateTime, Effect, FileSystem, Layer, Tracer } from "effect";
import { TestClock } from "effect/testing";

import { LaunchOrigins } from "../../src/dispatch/dispatch.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { reviewClaim } from "../../src/platform/platform.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { openReview } from "../../src/seal/seal.ts";
import {
  loadPlugin,
  makeHost,
  newSession,
} from "../dispatch-property-support.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

afterEach(verifyLogs);

const START = DateTime.makeUnsafe("2026-10-12T10:00:00.000Z");
const LEAD = SessionIdSchema.make("ses_origin-lead");
const CHILD = SessionIdSchema.make("ses_origin-child");
const CALL = CallIdSchema.make("call-origin");
const SEAL = SealIdSchema.make("directorate-20261012100000-0a1b2c");

for (const retainedHint of [true, false]) {
  test(`a subagent result after a clean restart settles its saved launch without scanning ${retainedHint ? "with its origin hint" : "by the parent's marker"}`, async () => {
    await runPromise(
      Effect.gen(function* restart() {
        yield* TestClock.setTime(DateTime.toEpochMillis(START));
        const fs = yield* FileSystem.FileSystem;
        const state = yield* fs.makeTempDirectoryScoped();
        const host = yield* makeHost;
        host.sessions.set(LEAD, newSession("directorate_liaison"));
        host.sessions.set(CHILD, newSession("directorate_auditor", LEAD));

        const first = yield* loadPlugin(host, state);
        yield* first.provide(
          openReview(
            SEAL,
            Effect.succeed({
              ledger: emptyLedger,
              out: undefined,
              seal: bareSeal({
                budgetMinutes: 60,
                children: [
                  new Dispatch({
                    agent: "directorate_auditor",
                    call: CALL,
                    prompt: "question: q",
                    startedAt: START,
                    status: "launching",
                  }),
                ],
                createdAt: START,
                deadline: DateTime.add(START, { hours: 1 }),
                id: SEAL,
                ownerSession: LEAD,
              }),
            })
          )
        );
        yield* first.record(LEAD, SEAL);

        if (retainedHint) {
          yield* first.provide(
            LaunchOrigins.use((origins) => origins.launch(CALL, SEAL, LEAD))
          );
        }

        yield* first.close;

        const holder = useProcessClaims((claims) =>
          claims.holderOf(reviewClaim(SEAL))
        ).pipe(Effect.provide(writerCapabilities));

        assert.equal(yield* holder, undefined);
        const returning = yield* loadPlugin(host, state);
        const tracer = yield* Effect.tracer;
        const scans: string[] = [];

        const watched = Tracer.make({
          context: tracer.context,
          span(options) {
            if (
              /^Records\.(?:list|listWithout|openSeals)$/u.test(options.name)
            ) {
              scans.push(options.name);
            }

            return tracer.span(options);
          },
        });

        yield* host
          .hook("execute.after", {
            agent: "directorate_liaison",
            id: CALL,
            result: {
              content: "done",
              metadata: { sessionID: CHILD, status: "completed" },
            },
            sessionID: LEAD,
            status: "completed",
            tool: "subagent",
          })
          .pipe(Effect.provideService(Tracer.Tracer, watched));

        assert.deepEqual(
          (yield* returning.load(SEAL)).children.map(
            ({ call, session, status }) => ({ call, session, status })
          ),
          [{ call: CALL, session: CHILD, status: "completed" }]
        );
        assert.deepEqual(scans, []);
        assert.ok(yield* holder);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
      )
    );
  });
}
