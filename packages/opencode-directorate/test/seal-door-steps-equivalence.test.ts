import assert from "node:assert/strict";
import { test } from "node:test";

import { Arbitrary, DateTime, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Actor, Liaison } from "../src/feature/agents/agent.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { Claims, Host, ToolCatalog } from "../src/platform/platform.ts";
import { Records, StoreVersion } from "../src/records/records.ts";
import { doorSteps } from "../src/seal/door-steps.ts";
import {
  BackgroundWrite,
  RecoveryWake,
  ShipLink,
  Takeover,
  ToolCall,
} from "../src/seal/door.ts";
import { Seal } from "../src/seal/record.ts";
import { sessionsBase } from "../src/seal/sessions.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";

const Input = Schema.Struct({
  checkpoint: Schema.Boolean,
  failed: Schema.Boolean,
  keeps: Schema.Boolean,
  ledger: Schema.Boolean,
  locked: Schema.Boolean,
  owner: Schema.Boolean,
  ownerOnly: Schema.Boolean,
  reported: Schema.Boolean,
  revision: Schema.Literals(["empty", "ledger", "seal", "pair"]),
  showsReported: Schema.Boolean,
  writer: Schema.Literals([
    "tool",
    "background",
    "recovery",
    "ship",
    "takeover",
  ]),
});

const version = StoreVersion.make({ commit: null, ledger: null, seal: null });
const start = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const owner = SessionIdSchema.make("ses_lead");
const other = SessionIdSchema.make("ses_other");

const observe = (input: typeof Input.Type, extracted: boolean) =>
  Effect.gen(function* observeDoor() {
    const seal = bareSeal({
      deadline: DateTime.add(start, { seconds: input.locked ? 0 : 60 }),
      ownerSession: owner,
      reportedAt: input.reported ? start : undefined,
    });

    const writer = {
      background: BackgroundWrite.make({}),
      recovery: RecoveryWake.make({}),
      ship: ShipLink.make({}),
      takeover: Takeover.make({}),
      tool: ToolCall.make({
        actor: Actor.make({
          agent: Liaison.id,
          session: input.owner ? owner : other,
        }),
        callers: input.ownerOnly ? "owner" : "participants",
        reported: input.showsReported ? "shown" : "refused",
        tool: "directorate_diff",
      }),
    }[input.writer];

    const trace: unknown[] = [];

    const store = {
      commit: (id, revision) =>
        Effect.sync(() => {
          trace.push(["commit", id, revision]);

          return version;
        }),
      load: (id) =>
        Effect.sync(() => {
          trace.push(["load", id]);

          return seal;
        }),
      loadLedger: (id) =>
        Effect.sync(() => {
          trace.push(["ledger", id]);

          return emptyLedger;
        }),
    } satisfies Pick<Records["Service"], "commit" | "load" | "loadLedger">;

    const catalog = {
      keeps: (agent, tool) =>
        Effect.sync(() => {
          trace.push(["keeps", agent, tool]);

          return input.keeps;
        }),
    } satisfies Pick<ToolCatalog["Service"], "keeps">;

    const hintSeal: Claims["Service"]["hintSeal"] = (session, id) =>
      Effect.sync(() => {
        trace.push(["hint", session, id]);
      });

    // SAFETY: the selected door steps only use these Records, ToolCatalog, and Claims methods; no host RPC is needed.
    const before = yield* sessionsBase.pipe(
      Effect.provideService(
        Records,
        Object.assign(Object.create(null) as Records["Service"], store)
      ),
      Effect.provideService(
        ToolCatalog,
        Object.assign(Object.create(null) as ToolCatalog["Service"], catalog)
      ),
      Effect.provideService(
        Claims,
        Object.assign(Object.create(null) as Claims["Service"], {
          hintSeal,
          sealHints: Effect.sync(() => new Map()),
        })
      ),
      Effect.provideService(Host, Object.create(null) as Host["Service"])
    );

    const steps = extracted ? doorSteps(store, catalog, before.attend) : before;

    const result = yield* Effect.gen(function* stageAndCommit() {
      const staged = yield* steps.stage(seal.id, writer, (review) =>
        Effect.gen(function* transition() {
          trace.push("body");

          if (input.checkpoint) {
            yield* review.checkpoint(
              Seal.make({ ...seal, description: "checkpoint" })
            );
            trace.push("after checkpoint");
          }

          if (input.ledger) {
            assert.equal(yield* review.ledger, emptyLedger);
          }

          if (input.failed) {
            return yield* Effect.fail("body failed");
          }

          return {
            ...((input.revision === "pair" || input.revision === "ledger") && {
              ledger: emptyLedger,
            }),
            ...((input.revision === "pair" || input.revision === "seal") && {
              seal: Seal.make({ ...seal, description: "final" }),
            }),
            out: "body output",
          };
        })
      );

      const committed = yield* steps.commit(seal.id, staged);

      return { committed, staged };
    }).pipe(Effect.result);

    return { result, trace };
  });

test("10,000 fixed door inputs preserve staging, commit, and ordered effects", () =>
  Effect.runPromise(
    Effect.gen(function* compare() {
      const samples = yield* Arbitrary.sampleEffect(Arbitrary.schema(Input), {
        count: 10_000,
        seed: "w1-e/door-steps-v1",
        size: 4,
      });

      yield* TestClock.setTime(DateTime.toEpochMillis(start));

      for (const [index, input] of samples.entries()) {
        assert.deepEqual(
          yield* observe(input, true),
          yield* observe(input, false),
          `case ${index}`
        );
      }
    }).pipe(Effect.provide(TestClock.layer()))
  ));
