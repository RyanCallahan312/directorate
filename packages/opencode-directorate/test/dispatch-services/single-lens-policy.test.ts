import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Result,
} from "effect";
import { TestClock } from "effect/testing";

import {
  assignedLens,
  decodeAssignment,
} from "../../src/dispatch/assignment.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { ModeSchema } from "../../src/review/request.ts";
import type { Mode } from "../../src/review/request.ts";
import { permittedLenses, routeLenses } from "../../src/review/routing.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { openReview } from "../../src/seal/seal.ts";
import {
  loadPlugin,
  makeHost,
  newSession,
} from "../dispatch-property-support.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const START = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
const LEAD = SessionIdSchema.make("ses_lens-lead");
const CHILD = SessionIdSchema.make("ses_lens-child");
const SEAL = SealIdSchema.make("directorate-20261201100000-1e5501");

const fresh = (prompt: string, agent = "directorate_auditor") =>
  Option.getOrThrow(decodeAssignment({ agent, prompt }));

const lensOf = (
  prompt: string,
  mode: Mode = "standard",
  lensesOff?: readonly string[]
) =>
  Result.match(assignedLens(fresh(prompt), bareSeal({ lensesOff, mode })), {
    onFailure: ({ message }) => `refused: ${message}`,
    onSuccess: (lens) => lens ?? "none",
  });

test("an Auditor binds exactly one lens its mode permits and settings leave enabled", () => {
  assert.equal(lensOf("lens: correctness\nquestion: q"), "correctness");
  assert.equal(lensOf("  LENS:  Security  \nquestion: q"), "security");
  assert.equal(lensOf("lens: quality", "standard"), "quality");
  assert.equal(lensOf("lens: impact", "iterate"), "impact");

  assert.match(
    lensOf("question: q"),
    /^refused: .*needs exactly one "lens:" line/u
  );
  assert.match(lensOf("lens:\nquestion: q"), /needs exactly one "lens:" line/u);

  for (const bundled of [
    "lens: correctness, impact",
    "lens: correctness + impact",
    "lens: correctness and impact",
    "lens: correctness/impact",
    "lens: correctness\nlens: impact",
  ]) {
    assert.match(
      lensOf(bundled, "iterate"),
      /takes exactly one lens; this assignment names 2 \(correctness, impact\)\. Dispatch one directorate_auditor per lens\. Nothing was dispatched\.$/u,
      bundled
    );
  }

  assert.match(lensOf("lens: style"), /"style" is not a Directorate lens/u);
  assert.match(
    lensOf("lens: quality", "iterate"),
    /The quality lens is not part of a iterate review; use one of: correctness, security, performance, impact\./u
  );
  assert.match(
    lensOf("lens: docs", "standard", ["docs"]),
    /The docs lens is disabled for this review/u
  );
});

test("other agents take no lens, and a follow-up keeps its run's lens", () => {
  const seal = bareSeal({
    children: [
      new Dispatch({
        agent: "directorate_auditor",
        call: CallIdSchema.make("call-1"),
        lens: "security",
        prompt: "lens: security\nquestion: q",
        session: CHILD,
        startedAt: START,
        status: "completed",
      }),
    ],
    mode: "iterate",
  });

  for (const agent of ["directorate_seat", "directorate_compliance"]) {
    assert.deepEqual(
      assignedLens(fresh("lens: a, b", agent), seal),
      Result.succeed(undefined)
    );
  }

  const followUp = Option.getOrThrow(
    decodeAssignment({
      agent: "directorate_auditor",
      prompt: "also check the batch path",
      sessionID: CHILD,
    })
  );

  assert.deepEqual(assignedLens(followUp, seal), Result.succeed("security"));
});

test("risk-surface routing gives one lens per route, only from the mode's permitted lenses", () => {
  const paths = [
    "src/auth/session.ts",
    "db/migrations/0042_tenants.sql",
    "test/auth.test.ts",
    "README.md",
    "web/components/Login.tsx",
    ".github/workflows/ci.yml",
    "src/cache/pool.ts",
  ];

  const lenses = (mode: Mode, off?: readonly string[]) =>
    routeLenses(mode, off, paths).map(({ lens }) => lens);

  assert.deepEqual(lenses("iterate"), [
    "correctness",
    "security",
    "performance",
    "impact",
  ]);
  assert.deepEqual(lenses("standard"), [
    "correctness",
    "security",
    "performance",
    "impact",
    "tests",
    "ops",
    "docs",
    "ux",
  ]);
  assert.deepEqual(lenses("deep-audit", ["ux", "docs"]), [
    "correctness",
    "security",
    "performance",
    "impact",
    "tests",
    "quality",
    "architecture",
    "ops",
  ]);
  assert.deepEqual(
    routeLenses("standard", undefined, ["src/math.ts"]).map(({ lens }) => lens),
    ["correctness"]
  );

  for (const mode of ModeSchema.literals) {
    const permitted = new Set(permittedLenses(mode, ["security"]));

    for (const { lens } of routeLenses(mode, ["security"], paths)) {
      assert.ok(permitted.has(lens), `${mode} routes ${lens}`);
    }
  }
});

const launchEvent = (call: string, prompt: string, sessionID?: string) => ({
  agent: "directorate_liaison",
  codemode: false,
  id: CallIdSchema.make(call),
  input: {
    agent: "directorate_auditor",
    description: call,
    prompt,
    ...(sessionID && { sessionID }),
  },
  sessionID: LEAD,
  tool: "subagent",
});

test("[case:single-lens-launch] an iterate review refuses a bundled, missing, or out-of-mode lens before any child runs, and records the one lens it admits", () =>
  runPromise(
    Effect.gen(function* singleLens() {
      yield* TestClock.setTime(DateTime.toEpochMillis(START));
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const host = yield* makeHost;
      host.sessions.set(LEAD, newSession("directorate_liaison"));
      const plugin = yield* loadPlugin(host, state);

      yield* plugin.provide(
        openReview(
          SEAL,
          Effect.succeed({
            ledger: emptyLedger,
            out: undefined,
            seal: bareSeal({
              budgetMinutes: 60,
              createdAt: START,
              deadline: DateTime.add(START, { hours: 1 }),
              id: SEAL,
              mode: "iterate",
              ownerSession: LEAD,
            }),
          })
        )
      );
      yield* plugin.record(LEAD, SEAL);

      const refusals = [
        [
          "call-bundled",
          "lens: correctness, impact\nquestion: q",
          /names 2 \(correctness, impact\)/u,
        ],
        ["call-missing", "question: q", /needs exactly one "lens:" line/u],
        [
          "call-quality",
          "lens: quality\nquestion: q",
          /not part of a iterate review/u,
        ],
      ] as const;

      for (const [call, prompt, message] of refusals) {
        const exit = yield* Effect.exit(
          host.hook("execute.before", launchEvent(call, prompt))
        );

        assert.ok(Exit.isFailure(exit), call);
        assert.match(Cause.pretty(exit.cause), message, call);
      }

      assert.deepEqual((yield* plugin.load(SEAL)).children, []);

      const admitted = launchEvent(
        "call-security",
        "lens: security\nquestion: q"
      );

      yield* host.hook("execute.before", admitted);

      assert.deepEqual(
        (yield* plugin.load(SEAL)).children.map(({ call, lens }) => ({
          call,
          lens,
        })),
        [{ call: "call-security", lens: "security" }]
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  ));
