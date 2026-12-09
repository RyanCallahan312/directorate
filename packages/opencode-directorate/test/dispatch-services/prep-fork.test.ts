import { afterEach, test } from "bun:test";
// The neutral Prep Session: one frozen prefix per review node, forked into single-lens specialist sessions with no peer findings.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Arbitrary,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
} from "effect";

import { Actor } from "../../src/agents/agent.ts";
import { PrepSessions } from "../../src/dispatch/prep.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { Entry, EntryIdSchema } from "../../src/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import type { SessionId } from "../../src/platform/host-id.ts";
import {
  Host,
  HostGeneration,
  SessionForks,
} from "../../src/platform/platform.ts";
import { CaptureArtifacts } from "../../src/records/records.ts";
import { FileEntry, Region, Anchor } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ChangeMaps } from "../../src/seal/seal.ts";
import { runScoped, scopedTest } from "../effect-test.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { verifyLogs } from "../logs.ts";
import { check } from "../property.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_lead");

const DIFF = [
  "diff --git a/src/auth.ts b/src/auth.ts",
  "@@ -1,2 +1,2 @@",
  "-export const check = (token: string) => token.length > 0",
  "+export const check = (token: string) => token === secret",
  " export const secret = load()",
].join("\n");

const sealAt = (
  node: string,
  children: readonly Dispatch[] = [],
  id = bareSeal({}).id
) =>
  bareSeal({
    children,
    id,
    files: [
      FileEntry.make({
        added: 1,
        path: "src/auth.ts",
        removed: 1,
        status: "modified",
      }),
    ],
    fingerprint: node,
    regions: [
      Region.make({
        file: "src/auth.ts",
        hunkStart: 2,
        id: "R1",
        newEnd: 2,
        newStart: 1,
        patchEnd: 5,
        patchStart: 2,
        readBy: [],
      }),
    ],
  });

/** A finding a specialist recorded: its title and id must never reach another specialist's prefix. */
const peerFinding = Entry.make({
  anchor: Anchor.make({
    endLine: 1,
    line: 1,
    path: "src/auth.ts",
    side: "new",
  }),
  consequence: "Anyone with a non-empty token passes.",
  createdAt: sealAt("n").createdAt,
  evidence: ["src/auth.ts:1"],
  id: EntryIdSchema.make("F1"),
  kind: "defect",
  lens: "security",
  quote: "export const check = (token: string) => token === secret",
  raisedBy: Actor.make({
    agent: "directorate_auditor",
    session: SessionIdSchema.make("ses_fork1"),
  }),
  severity: "blocking",
  status: "open",
  title: "Peer-only token bypass finding",
  trigger: "token = 'x'",
  verdicts: [],
});

const claimedBy = (session: SessionId) =>
  new Dispatch({
    agent: "directorate_auditor",
    call: CallIdSchema.make("c1"),
    lens: "security",
    prompt: "lens: security",
    session,
    startedAt: sealAt("n").createdAt,
    status: "running",
  });

/**
 * A host that creates, seeds, and removes sessions, optionally forks them natively, and can hold the next create or
 * synthetic until the test lets it go.
 */
const seedingHost = Effect.fnUntraced(function* seedingHost(
  native?: "child" | "grandchild",
  activation?: Scope.Scope
) {
  const created = yield* Ref.make<
    readonly { id: string; parentID?: string; agent?: string }[]
  >([]);

  const seeded = yield* Ref.make<
    readonly { sessionID: string; text: string }[]
  >([]);

  const removed = yield* Ref.make<readonly string[]>([]);
  const forked = yield* Ref.make<readonly string[]>([]);
  const diffReads = yield* Ref.make(0);

  const holds = yield* Ref.make<{
    create?: Deferred.Deferred<true>;
    synthetic?: Deferred.Deferred<true>;
  }>({});

  const reached = yield* Deferred.make<string>();

  const held = Effect.fnUntraced(function* held(
    step: "create" | "synthetic",
    id: string
  ) {
    const gate = (yield* Ref.get(holds))[step];

    if (gate) {
      yield* Ref.update(holds, (h) => ({ ...h, [step]: undefined }));
      yield* Deferred.succeed(reached, id);
      yield* Deferred.await(gate);
    }
  });

  const session = {
    create: Effect.fnUntraced(function* create(input: {
      agent?: string;
      parentID?: string;
    }) {
      const id = `ses_fork${(yield* Ref.get(created)).length + 1}`;

      yield* Ref.update(created, (all) => [...all, { ...input, id }]);
      yield* held("create", id);

      return { id, parentID: input.parentID };
    }),
    remove: ({ sessionID }: { sessionID: string }) =>
      Ref.update(removed, (all) => [...all, sessionID]),
    synthetic: Effect.fnUntraced(function* synthetic(input: {
      sessionID: string;
      text: string;
    }) {
      yield* held("synthetic", input.sessionID);
      yield* Ref.update(seeded, (all) => [
        ...all,
        { sessionID: input.sessionID, text: input.text },
      ]);
    }),
    ...(native && {
      fork: Effect.fnUntraced(function* fork(input: { sessionID: string }) {
        const id = `ses_native${(yield* Ref.get(forked)).length + 1}`;

        yield* Ref.update(forked, (all) => [...all, input.sessionID]);

        return { id, parentID: native === "child" ? LEAD : input.sessionID };
      }),
    }),
  };

  // SAFETY: SessionForks reads only session.create, synthetic, remove, and fork from its host.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    session,
  });

  // The activation's services live as long as the test's scope, as the plugin's live as long as the activation.
  const prep = yield* Layer.build(
    PrepSessions.layer.pipe(
      Layer.provide(ChangeMaps.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mergeAll(HostGeneration.layer, SessionForks.layer).pipe(
            Layer.provide(Layer.succeed(Host, host))
          ),
          Layer.mock(CaptureArtifacts, {
            diffFile: () => "diff.patch",
            readDiff: () =>
              Ref.update(diffReads, (n) => n + 1).pipe(Effect.as(DIFF)),
          })
        )
      )
    )
  ).pipe(
    activation ? Scope.provide(activation) : (build) => build,
    Effect.map(Context.get(PrepSessions))
  );

  const hold = Effect.fnUntraced(function* holdNext(
    step: "create" | "synthetic"
  ) {
    const gate = yield* Deferred.make<true>();

    yield* Ref.update(holds, (h) => ({ ...h, [step]: gate }));

    return gate;
  });

  return { created, diffReads, forked, hold, prep, reached, removed, seeded };
});

const auditor = (title: string) => ({
  agent: "directorate_auditor",
  parent: LEAD,
  title,
});

test(
  "[case:prep-fork-isolation] Fork 2, created while Fork 1 records a candidate, starts with exactly the node's neutral prep prefix and no ledger entry",
  scopedTest(function* forkIsolation() {
    const host = yield* seedingHost();
    const seal = sealAt("node-1");

    const first = yield* host.prep.seed(seal, auditor("Auditor · security"));

    assert.ok(Option.isSome(first));

    const gate = yield* host.hold("create");

    const second = yield* host.prep
      .seed(seal, { ...auditor("Seat · model"), agent: "directorate_seat" })
      .pipe(Effect.forkChild);

    yield* Deferred.await(host.reached);

    // Fork 1 records a candidate finding while Fork 2 is being created.
    const ledger = emptyLedger.filed(peerFinding);

    assert.equal(ledger.entries.length, 1);
    yield* Deferred.succeed(gate, true);

    const forkTwo = yield* Fiber.join(second);
    const snapshot = Option.getOrThrow(yield* host.prep.snapshot(seal));
    const seeded = yield* Ref.get(host.seeded);

    assert.ok(Option.isSome(forkTwo));
    assert.deepEqual(
      seeded.map((s) => s.sessionID),
      [first.value, forkTwo.value]
    );
    assert.ok(
      seeded.every((s) => s.text === snapshot.prefix),
      "[assert:fork-prefix-is-neutral-snapshot] every fork starts with the byte-identical prep snapshot"
    );
    assert.ok(
      seeded.every(
        (s) => !s.text.includes(peerFinding.title) && !/\bF1\b/u.test(s.text)
      ),
      "no fork's prefix carries a peer's finding"
    );
    assert.match(snapshot.prefix, /^<directorate-prep seal="directorate-/u);
    assert.match(snapshot.prefix, /\[change map /u);
    assert.match(
      snapshot.prefix,
      /token === secret/u,
      "the riskiest hunks ride along"
    );
    assert.equal(yield* Ref.get(host.diffReads), 1, "one prep per review node");
    assert.deepEqual(
      (yield* Ref.get(host.created)).map((c) => [c.parentID, c.agent]),
      [
        [LEAD, "directorate_auditor"],
        [LEAD, "directorate_seat"],
      ],
      "each fork is a child of the launching session running its own agent"
    );

    yield* host.prep.seed(sealAt("node-2"), auditor("Auditor · next node"));
    assert.equal(
      yield* Ref.get(host.diffReads),
      2,
      "a new node gets its own prep"
    );

    const compliance = yield* host.prep.seed(seal, {
      ...auditor("Compliance"),
      agent: "directorate_compliance",
    });

    assert.ok(Option.isNone(compliance), "Compliance is never seeded");
  })
);

test(
  "the native fork is used once it forks into a child of the launching session; a fork under the prep session is removed and seeded instead",
  scopedTest(function* nativeFork() {
    const child = yield* seedingHost("child");
    const seal = sealAt("node-1");
    const native = yield* child.prep.seed(seal, auditor("Auditor · a"));
    const created = yield* Ref.get(child.created);

    assert.deepEqual(native, Option.some("ses_native1"));
    assert.deepEqual(
      created.map((c) => c.id),
      ["ses_fork1"],
      "only the prep session is created; the fork comes from it"
    );
    assert.deepEqual(yield* Ref.get(child.forked), ["ses_fork1"]);

    const grandchild = yield* seedingHost("grandchild");
    const fallback = yield* grandchild.prep.seed(seal, auditor("Auditor · a"));

    assert.deepEqual(fallback, Option.some("ses_fork2"));
    assert.deepEqual(yield* Ref.get(grandchild.removed), ["ses_native1"]);
  })
);

test(
  "[case:prep-release-cleanup] releasing a review mid-fork removes the pending fork, the unclaimed forks, and nothing a run claimed; aborting a fork removes what it created",
  scopedTest(function* releaseMidFork() {
    const host = yield* seedingHost();
    const seal = sealAt("node-1");

    const claimed = Option.getOrThrow(
      yield* host.prep.seed(seal, auditor("Auditor · a"))
    );

    const unclaimed = Option.getOrThrow(
      yield* host.prep.seed(seal, auditor("Auditor · b"))
    );

    const gate = yield* host.hold("create");

    const pending = yield* host.prep
      .seed(seal, auditor("Auditor · c"))
      .pipe(Effect.forkChild);

    const pendingId = yield* Deferred.await(host.reached);

    yield* host.prep.release(sealAt("node-1", [claimedBy(claimed)]));
    yield* Deferred.succeed(gate, true);

    const adopted = yield* Fiber.join(pending);

    assert.deepEqual(
      (yield* Ref.get(host.removed)).toSorted(),
      [unclaimed, pendingId].toSorted(),
      "[assert:release-leaves-no-fork] every fork no run claimed is removed, including one still being created"
    );

    assert.ok(Option.isNone(adopted), "a released review adopts no fork");
    assert.ok(
      Option.isNone(yield* host.prep.seed(seal, auditor("Auditor · d")))
    );
    assert.equal(
      (yield* Ref.get(host.created)).length,
      3,
      "nothing is created after release"
    );

    const aborted = yield* seedingHost();
    const synthetic = yield* aborted.hold("synthetic");

    const seeding = yield* aborted.prep
      .seed(seal, auditor("Auditor · e"))
      .pipe(Effect.forkChild);

    const abortedId = yield* Deferred.await(aborted.reached);

    yield* Fiber.interrupt(seeding);
    yield* Deferred.succeed(synthetic, true);
    assert.deepEqual(yield* Ref.get(aborted.removed), [abortedId]);
  })
);

test(
  "[case:prep-release-during-prepare] a review released while its first native prep session is being created removes that session once it exists, and no fork follows",
  scopedTest(function* releaseDuringPrepare() {
    const host = yield* seedingHost("child");
    const seal = sealAt("node-1");
    const gate = yield* host.hold("create");

    const seeding = yield* host.prep
      .seed(seal, auditor("Auditor · a"))
      .pipe(Effect.forkChild);

    const source = yield* Deferred.await(host.reached);

    // The release runs until it waits on the prep session still being created; only then does the host answer.
    const releasing = yield* host.prep
      .release(seal)
      .pipe(Effect.forkChild({ startImmediately: true }));

    yield* Deferred.succeed(gate, true);
    yield* Fiber.join(releasing);

    assert.deepEqual(yield* Fiber.join(seeding), Option.none());
    assert.deepEqual(
      yield* Ref.get(host.removed),
      [source],
      "[assert:late-prep-removed] the prep session created after release is removed, before release returns"
    );
    assert.deepEqual(yield* Ref.get(host.forked), [], "nothing forks from it");
  })
);

test(
  "[case:prep-activation-close] closing the activation before the review files removes its prep session and keeps the forks a run may have claimed",
  scopedTest(function* activationCloses() {
    const activation = yield* Scope.make();
    const host = yield* seedingHost("child", activation);
    const seal = sealAt("node-1");
    const fork = yield* host.prep.seed(seal, auditor("Auditor · a"));

    yield* Scope.close(activation, Exit.void);

    assert.deepEqual(fork, Option.some("ses_native1"));
    assert.deepEqual(
      yield* Ref.get(host.removed),
      ["ses_fork1"],
      "[assert:activation-removes-prep] the activation's close removes the prep session and leaves the fork"
    );
  })
);

test(
  "[case:prep-reviews-independent] one review's slow prep never holds another review's launch",
  scopedTest(function* independentReviews() {
    const host = yield* seedingHost("child");
    const gate = yield* host.hold("create");

    const slow = yield* host.prep
      .seed(sealAt("node-1"), auditor("Auditor · a"))
      .pipe(Effect.forkChild);

    yield* Deferred.await(host.reached);

    const other = yield* host.prep
      .seed(
        sealAt(
          "node-9",
          [],
          SealIdSchema.make("directorate-20260101000000-abcdee")
        ),
        auditor("Auditor · b")
      )
      .pipe(Effect.timeoutOption(Duration.seconds(5)));

    assert.deepEqual(
      other,
      Option.some(Option.some("ses_native1")),
      "[assert:prep-not-serialized] the other review seeds while the first one's prep session is still being created"
    );

    yield* Deferred.succeed(gate, true);
    assert.deepEqual(yield* Fiber.join(slow), Option.some("ses_native2"));
  })
);

const Interleaving = Schema.Struct({
  agents: Schema.Array(
    Schema.Literals(["directorate_auditor", "directorate_seat"])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  claimed: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 0 })),
  releaseAfter: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 0 })),
});

test("[case:prep-fork-property] for any interleaving of concurrent seeds and a release, every fork shares one prefix and none survives release unless a run claimed it", () =>
  runScoped(
    check(
      Arbitrary.schema(Interleaving),
      ({ agents, claimed, releaseAfter }) =>
        Effect.gen(function* interleave() {
          const host = yield* seedingHost();
          const seal = sealAt("node-1");

          const seeds = yield* Effect.forEach(
            agents,
            (agent, i) =>
              host.prep.seed(seal, { ...auditor(`Specialist ${i}`), agent }),
            { concurrency: "unbounded" }
          ).pipe(Effect.forkChild);

          yield* Effect.yieldNow.pipe(Effect.repeat({ times: releaseAfter }));

          const done = (yield* Ref.get(host.seeded)).slice(0, claimed);

          yield* host.prep.release(
            sealAt(
              "node-1",
              done.map((s) => claimedBy(SessionIdSchema.make(s.sessionID)))
            )
          );
          yield* Fiber.join(seeds);

          const created = (yield* Ref.get(host.created)).map((c) => c.id);
          const removed = new Set(yield* Ref.get(host.removed));
          const kept = new Set(done.map((s) => s.sessionID));

          const texts = new Set(
            (yield* Ref.get(host.seeded)).map((s) => s.text)
          );

          return (
            texts.size <= 1 &&
            created.every((id) => removed.has(id) !== kept.has(id))
          );
        }).pipe(Effect.scoped),
      { runs: 40, seed: 0x9e_3f }
    )
  ));
