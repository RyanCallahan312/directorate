import { test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { DateTime, Effect, Layer, Result } from "effect";

import { Actor } from "../../src/agents/agent.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { Entry, EntryIdSchema, Ledger } from "../../src/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import {
  GitCommands,
  GitHistory,
  GitHub,
  GitListing,
  Worktree,
} from "../../src/platform/platform.ts";
import { CaptureArtifacts, ReportReader } from "../../src/records/records.ts";
import { Gates, pushedBack } from "../../src/report/directive.ts";
import { issueDirective } from "../../src/report/filing.ts";
import {
  coverageGate,
  dossierGate,
  driftGate,
  heldBeforeFreshness,
  heldDrift,
  Hold,
  personnelGate,
  pushesBack,
  seatsGate,
} from "../../src/report/gates.ts";
import { ContentHashSchema, DeltaNode } from "../../src/seal/graph.ts";
import { Anchor, Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";

const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const region = (id: string, ownerRead?: boolean) =>
  Region.make({
    file: "src/a.ts",
    id,
    newEnd: 2,
    newStart: 1,
    ownerRead,
    patchEnd: 2,
    patchStart: 1,
    readBy: [],
  });

const running = new Dispatch({
  agent: "directorate_auditor",
  call: CallIdSchema.make("call_1"),
  prompt: "question: is it safe?",
  session: SessionIdSchema.make("ses_scout"),
  startedAt: T0,
  status: "running",
});

const openEntry = Entry.make({
  anchor: Anchor.make({ endLine: 1, line: 1, path: "src/a.ts", side: "new" }),
  consequence: "c",
  createdAt: T0,
  evidence: ["src/a.ts:1"],
  id: EntryIdSchema.make("F1"),
  kind: "defect",
  lens: "correctness",
  quote: "q",
  raisedBy: Actor.make({
    agent: "directorate_auditor",
    session: SessionIdSchema.make("ses_scout"),
  }),
  severity: "minor",
  status: "open",
  title: "t",
  trigger: "x",
  verdicts: [],
});

const openLedger = Ledger.make({ entries: [openEntry], notes: [] });

const coverageHold = Hold.make({ ids: ["R1"], key: "coverage", message: "m" });

test("a reported seal returns stored Markdown without loading the ledger or running gates", async () => {
  const seal = bareSeal({ regions: [region("R1")], reportedAt: T0 });
  const reads: string[] = [];

  const artifacts = Layer.mock(CaptureArtifacts, {
    snapDir: () => assert.fail("unexpected snapshot access"),
    baseDir: () => assert.fail("unexpected baseline access"),
    diffFile: () => assert.fail("readback must not compute a diff path"),
  });

  const reports = Layer.mock(ReportReader, {
    readReport: (id) =>
      Effect.sync(() => {
        reads.push(id);

        return "saved\n";
      }),
  });

  const result = await Effect.runPromise(
    issueDirective(
      {
        ledger: Effect.sync(() =>
          assert.fail("reported filing loaded the ledger")
        ),
        seal,
      },
      { approach: "ignored", synthesis: undefined }
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          artifacts,
          reports,
          Layer.mock(GitCommands, {}),
          Layer.mock(GitHistory, {}),
          Layer.mock(GitHub, {}),
          Layer.mock(GitListing, {}),
          Layer.mock(Worktree, {}),
          NodeCrypto.layer
        )
      )
    )
  );

  assert.deepEqual(reads, [seal.id]);
  assert.deepEqual(result, {
    out: Result.succeed({ md: "saved\n", seal: undefined }),
  });
});

test("gates refire for unseen gap IDs or a different drift fingerprint", () => {
  let seal = bareSeal({});

  for (const fingerprint of ["A", "B", "A"]) {
    const held = heldDrift(seal, {
      changed: [],
      fingerprint,
    });

    assert.ok(held);
    assert.match(held.message, /^Protocol hold \(Containment Drift\):/u);
    assert.deepEqual(held.remembered, { freshness: fingerprint });
    seal = pushedBack(seal, held.remembered);
  }

  assert.deepEqual(
    heldDrift(seal, { changed: [], fingerprint: "A" }),
    undefined
  );

  const unread = bareSeal({ regions: [region("R1")] });
  const firstGap = heldBeforeFreshness(unread, emptyLedger, "normal");
  assert.deepEqual(firstGap?.remembered, { coverage: ["R1"] });
  assert.notEqual(firstGap, undefined);

  const remembered = pushedBack(unread, firstGap.remembered);
  assert.equal(
    heldBeforeFreshness(remembered, emptyLedger, "normal"),
    undefined
  );
  assert.deepEqual(
    heldBeforeFreshness(
      bareSeal({
        gates: remembered.gates,
        regions: [region("R1"), region("R2")],
      }),
      emptyLedger,
      "normal"
    )?.remembered,
    { coverage: ["R1", "R2"] }
  );
});

test("the drift gate names changed files and guides the Liaison to a stale Directive and recheck", () => {
  const seal = bareSeal({ refreshes: 1 });
  const message = driftGate(seal, "moved", ["src/a.ts", "src/b.ts"]);

  assert.match(message ?? "", /Changes: `src\/a\.ts`, `src\/b\.ts`/u);
  assert.match(
    message ?? "",
    /directorate_report again to file a stale Directive/u
  );
  assert.match(message ?? "", /start a new seal with recheck/u);
  assert.equal(driftGate(seal, seal.fingerprint, []), undefined);
});

test("an iterate seal with a lineage snapshot queues drift as the next delta; other modes and unpinned seals still hold", () => {
  const delta = DeltaNode.make({
    baseSha: "base",
    depth: 0,
    files: { "src/a.ts": ContentHashSchema.make("h1") },
    headSha: "head",
    id: SealIdSchema.make("directorate-20260101000000-abcdef"),
    postImage: "worktree",
    root: SealIdSchema.make("directorate-20260101000000-abcdef"),
  });

  assert.equal(
    driftGate(bareSeal({ delta, mode: "iterate" }), "moved", ["src/a.ts"]),
    undefined
  );
  assert.ok(
    (driftGate(bareSeal({ delta, mode: "standard" }), "moved", ["src/a.ts"]) ??
      "") !== ""
  );
  assert.ok(
    (driftGate(bareSeal({ mode: "iterate" }), "moved", ["src/a.ts"]) ?? "") !==
      ""
  );
});

test("Coverage, Seats, Active Personnel, and the Dossier are considered in order before freshness", () => {
  const everything = bareSeal({
    children: [running],
    panel: ["openai/gpt"],
    regions: [region("R1")],
  });

  const order: string[] = [];
  let seal = everything;

  for (;;) {
    const held = heldBeforeFreshness(seal, openLedger, "normal");

    if (!held) {
      break;
    }

    order.push(held.message.slice(0, held.message.indexOf(")") + 1));
    seal = pushedBack(seal, held.remembered);
  }

  assert.deepEqual(order, [
    "Protocol hold (Coverage)",
    "Protocol hold (Seats)",
    "Protocol hold (Active Personnel)",
    "Protocol hold (Unverified Dossier)",
  ]);
  assert.equal(
    heldBeforeFreshness(everything, openLedger, "locked"),
    undefined
  );
});

test("pushesBack: locked never pushes back; only newly seen ids push", () => {
  const cases = [
    {
      expected: undefined,
      gates: Gates.make({}),
      name: "locked, with a new id",
      phase: "locked",
    },
    {
      expected: undefined,
      gates: Gates.make({ coverage: ["R1"] }),
      name: "every id seen",
      phase: "normal",
    },
    {
      expected: { coverage: ["R1"] },
      gates: Gates.make({}),
      name: "nothing seen yet",
      phase: "normal",
    },
    {
      expected: { coverage: ["R0", "R1"] },
      gates: Gates.make({ coverage: ["R0"] }),
      name: "a new id beside a seen one, in drain",
      phase: "drain",
    },
  ] as const;

  for (const { expected, gates, name, phase } of cases) {
    assert.deepEqual(
      pushesBack(bareSeal({ gates }), phase, coverageHold),
      expected,
      name
    );
  }
});

test("each gap gate reads its own protocol hold, and holds nothing when there is no gap", () => {
  const cases = [
    {
      empty: coverageGate(bareSeal({})),
      held: coverageGate(bareSeal({ regions: [region("R1")] })),
      ids: ["R1"],
      key: "coverage",
      message:
        /^Protocol hold \(Coverage\): 1 of 1 regions unread: R1 src\/a\.ts:1-2\./u,
    },
    {
      empty: seatsGate(bareSeal({ regions: [region("R1", true)] }), "normal"),
      held: seatsGate(
        bareSeal({ panel: ["openai/gpt"], regions: [region("R1", true)] }),
        "normal"
      ),
      ids: ["openai/gpt:0"],
      key: "panel",
      message:
        /^Protocol hold \(Seats\): 1 of 1 Directorate Seats returned no review: gpt \(not launched\)\./u,
    },
    {
      empty: personnelGate(bareSeal({})),
      held: personnelGate(bareSeal({ children: [running] })),
      ids: ["call_1"],
      key: "children",
      message:
        /^Protocol hold \(Active Personnel\): Still running: directorate_auditor \(ses_scout\)\./u,
    },
    {
      empty: dossierGate(emptyLedger),
      held: dossierGate(openLedger),
      ids: ["F1:open:0:0"],
      key: "open",
      message:
        /^Protocol hold \(Unverified Dossier\): 1 entries are unresolved: F1 \(minor, by directorate_auditor\)\./u,
    },
  ] as const;

  for (const { empty, held, ids, key, message } of cases) {
    assert.equal(empty, undefined, `${key}: no gap`);
    assert.ok(held, `${key}: a gap`);
    assert.equal(held.key, key);
    assert.deepEqual(held.ids, ids);
    assert.match(held.message, message);
  }

  assert.match(
    seatsGate(
      bareSeal({ panel: ["openai/gpt"], regions: [region("R1", true)] }),
      "drain"
    )?.message ?? "",
    /Seats can no longer be launched or continued during drain\./u
  );
});
