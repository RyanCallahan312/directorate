import { afterEach, test } from "bun:test";
// The neutral Prep Session: one frozen prefix per review node, forked into single-lens specialist sessions with no peer findings.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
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

import { PrepSessions } from "../../src/dispatch/prep.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import type { SessionId } from "../../src/platform/host-id.ts";
import {
  ForkRequest,
  Host,
  SessionForks,
} from "../../src/platform/platform.ts";
import { CaptureArtifacts } from "../../src/records/records.ts";
import { FileEntry, Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ChangeMaps } from "../../src/seal/seal.ts";
import { seedingRecords, seedingSessions } from "../blackbox/doubles.ts";
import { runScoped, scopedTest } from "../effect-test.ts";
import { bareSeal } from "../fixtures.ts";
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

/** The node's prep prefix, written out: its Change Map and its riskiest hunk (the seal states no intent). */
const PREFIX = [
  '<directorate-prep seal="directorate-20260101000000-abcdef">',
  "",
  "Shared, neutral context for every specialist of this review: the intent brief, the Change Map, and the highest-risk hunks of the sealed change. It holds no findings. Your own assignment follows; this context does not replace reading the regions it asks about with directorate_diff.",
  "",
  "[change map directorate-20260101000000-abcdef · 1 files, 2 changed lines · 1 of 1 files accounted in 1 clusters · mechanical]",
  "Clusters (highest risk first; pass cluster for its files, read regions with directorate_diff file):",
  "- C1 src · 1 file, 2 lines · risk 4 · mechanical",
  "  1 file, +1 −1 · risk surfaces: security",
  "",
  "Public API surfaces touched: none",
  "Caller edges: none between changed files",
  "",
  "Highest-risk files:",
  "- src/auth.ts · modified +1 −1 · 1 region · risk 4 · security",
  "",
  "Highest-risk hunks:",
  "### R1 src/auth.ts",
  "@@ -1,2 +1,2 @@",
  "-export const check = (token: string) => token.length > 0",
  "+export const check = (token: string) => token === secret",
  " export const secret = load()",
  "",
  "</directorate-prep>",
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
const sessionHost = Effect.fnUntraced(function* sessionHost(
  native?: "child" | "grandchild"
) {
  const records = seedingRecords();

  const seeded = yield* Ref.make<
    readonly { sessionID: string; text: string }[]
  >([]);

  const forked = yield* Ref.make<readonly string[]>([]);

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

  const nativeFork = native
    ? {
        fork: Effect.fnUntraced(function* fork(input: { sessionID: string }) {
          const id = `ses_native${(yield* Ref.get(forked)).length + 1}`;

          yield* Ref.update(forked, (all) => [...all, input.sessionID]);

          return { id, parentID: native === "child" ? LEAD : input.sessionID };
        }),
      }
    : {};

  const session = {
    ...seedingSessions(records, "ses_fork", ({ id }) => held("create", id)),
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
    ...nativeFork,
  };

  // SAFETY: SessionForks reads only session.create, synthetic, remove, and fork from its host.
  const host = fromPartial<Plugin.Context>({
    session,
  });

  const hold = Effect.fnUntraced(function* holdNext(
    step: "create" | "synthetic"
  ) {
    const gate = yield* Deferred.make<true>();

    yield* Ref.update(holds, (h) => ({ ...h, [step]: gate }));

    return gate;
  });

  const forks = yield* SessionForks.pipe(
    Effect.provide(SessionForks.layer),
    Effect.provideService(Host, host)
  );

  return { ...records, forked, forks, hold, host, reached, seeded };
});

/** The PrepSessions service of an activation over a {@link sessionHost}, counting each read of the sealed patch. */
const seedingHost = Effect.fnUntraced(function* seedingHost(
  native?: "child" | "grandchild",
  activation?: Scope.Scope
) {
  const sessions = yield* sessionHost(native);
  const diffReads = yield* Ref.make(0);

  // The activation's services live as long as the test's scope, as the plugin's live as long as the activation.
  const prep = yield* Layer.build(
    PrepSessions.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SessionForks, sessions.forks),
          // No Change Map was queried yet: prep maps the seal itself.
          Layer.mock(ChangeMaps, { cached: () => Effect.succeedNone }),
          Layer.mock(CaptureArtifacts, {
            diffFile: () => "diff.patch",
            snapDir: () => "snapshot",
            baseDir: () => "base",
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

  return { ...sessions, diffReads, prep };
});

const auditor = (title: string) => ({
  agent: "directorate_auditor",
  parent: LEAD,
  title,
});

test(
  "[case:prep-fork-isolation] two forks of a review node, the second created while the first runs, both start with exactly the node's neutral prep prefix",
  scopedTest(function* forkIsolation() {
    const host = yield* seedingHost();
    const seal = sealAt("node-1");
    const first = yield* host.prep.seed(seal, auditor("Auditor · security"));
    const gate = yield* host.hold("create");

    const second = yield* host.prep
      .seed(seal, { ...auditor("Seat · model"), agent: "directorate_seat" })
      .pipe(Effect.forkChild);

    yield* Deferred.await(host.reached);
    yield* Deferred.succeed(gate, true);

    const forkTwo = yield* Fiber.join(second);

    assert.deepEqual(
      [first, forkTwo],
      [Option.some("ses_fork1"), Option.some("ses_fork2")]
    );
    assert.deepEqual(
      yield* Ref.get(host.seeded),
      [
        { sessionID: "ses_fork1", text: PREFIX },
        { sessionID: "ses_fork2", text: PREFIX },
      ],
      "[assert:fork-prefix-is-neutral-snapshot] every fork starts with the byte-identical prep prefix"
    );
    assert.equal(yield* Ref.get(host.diffReads), 1, "one prep per review node");
    assert.deepEqual(
      host.created.map((c) => [c.parentID, c.agent]),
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

const forkOf = (source?: SessionId) =>
  ForkRequest.make({
    agent: "directorate_auditor",
    parent: LEAD,
    prefix: "prefix",
    source,
    title: "Auditor · a",
  });

const SOURCE = SessionIdSchema.make("ses_prep");

test(
  "SessionForks forks the prep session natively once the fork is a child of the launching session, and creates nothing",
  scopedTest(function* nativeChild() {
    const host = yield* sessionHost("child");

    assert.deepEqual(
      yield* host.forks.fork(forkOf(SOURCE)),
      Option.some("ses_native1")
    );
    assert.deepEqual(yield* Ref.get(host.forked), [SOURCE]);
    assert.deepEqual(host.created, []);
  })
);

test(
  "SessionForks removes a native fork under the prep session and seeds a child of the launching session instead",
  scopedTest(function* nativeGrandchild() {
    const host = yield* sessionHost("grandchild");

    assert.deepEqual(
      yield* host.forks.fork(forkOf(SOURCE)),
      Option.some("ses_fork1")
    );
    assert.deepEqual(host.removed, ["ses_native1"]);
    assert.deepEqual(host.created, [
      {
        agent: "directorate_auditor",
        id: "ses_fork1",
        parentID: LEAD,
        title: "Auditor · a",
      },
    ]);
    assert.deepEqual(yield* Ref.get(host.seeded), [
      { sessionID: "ses_fork1", text: "prefix" },
    ]);
  })
);

test(
  "SessionForks prepares a prep session only on a host that forks natively",
  scopedTest(function* prepares() {
    const native = yield* sessionHost("child");
    const seeding = yield* sessionHost();

    assert.deepEqual(
      yield* native.forks.prepare(LEAD, "Directorate prep", "prefix"),
      Option.some("ses_fork1")
    );
    assert.deepEqual(yield* Ref.get(native.seeded), [
      { sessionID: "ses_fork1", text: "prefix" },
    ]);
    assert.deepEqual(
      yield* seeding.forks.prepare(LEAD, "Directorate prep", "prefix"),
      Option.none()
    );
    assert.deepEqual(seeding.created, []);
  })
);

test(
  "SessionForks removes a session it created when the fork is interrupted while its prefix is seeded",
  scopedTest(function* interrupted() {
    const host = yield* sessionHost();
    const synthetic = yield* host.hold("synthetic");
    const forking = yield* host.forks.fork(forkOf()).pipe(Effect.forkChild);
    const created = yield* Deferred.await(host.reached);

    yield* Fiber.interrupt(forking);
    yield* Deferred.succeed(synthetic, true);

    assert.deepEqual(host.removed, [created]);
    assert.deepEqual(yield* Ref.get(host.seeded), []);
  })
);

test(
  "[case:prep-release-cleanup] releasing a review mid-fork removes the pending fork and the unclaimed forks, and nothing a run claimed",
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
      host.removed.toSorted(),
      [unclaimed, pendingId].toSorted(),
      "[assert:release-leaves-no-fork] every fork no run claimed is removed, including one still being created"
    );

    assert.ok(Option.isNone(adopted), "a released review adopts no fork");
    assert.ok(
      Option.isNone(yield* host.prep.seed(seal, auditor("Auditor · d")))
    );
    assert.equal(host.created.length, 3, "nothing is created after release");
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
      host.removed,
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
      host.removed,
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

test("[case:prep-fork-property] for any interleaving of concurrent seeds and a release, every fork shares one prefix and none survives release unless a run claimed it", async () =>
  await runScoped(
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

          const created = host.created.map((c) => c.id);
          const removed = new Set(host.removed);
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
