// The session's Binding: a replacement interrupted between its two records is repaired from its pending-binding intent
// (an uncommitted new review is cleaned away and never captured again; a committed one finishes), an old review's filing
// never erases a newer review's marker, and a takeover commits before the review it replaces is filed.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Location } from "@opencode/schema/location";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Arbitrary,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Schema,
} from "effect";
import { badArgument } from "effect/PlatformError";

import { bindingClaim } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { hostLocationKey, nodeLayer } from "../src/platform/platform.ts";
import { RequestIdSchema } from "../src/platform/reply-channel.ts";
import type { RequestId } from "../src/platform/reply-channel.ts";
import { Records, StateRoot } from "../src/records/records.ts";
import { sealIdIn, SealIdSchema } from "../src/seal/seal-id.ts";
import {
  activationLatches,
  StartCancelled,
} from "../src/workflow/review/binding/cancellation-latches.ts";
import type { BindingCancellationLatches } from "../src/workflow/review/binding/cancellation-latches.ts";
import { BindingIntent } from "../src/workflow/review/binding/intent.ts";
import { interruptedReview } from "../src/workflow/review/interrupted.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import {
  harness,
  reload,
  repo,
  settled,
  state,
  testWorld,
  twoLocations,
} from "./harness.ts";
import type { Harness } from "./harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";
import { processClaims, writerCapabilities } from "./process-claims.ts";
import { check as checkLatches } from "./property.ts";

afterEach(verifyLogs);

test("interruption counts at creation, strictly after resume, and always when halted", () => {
  const createdAt = DateTime.makeUnsafe(10);
  const resumedAt = DateTime.makeUnsafe(20);
  const review = { createdAt };
  const resumed = { createdAt, resumedAt };
  const id = SessionMessage.ID.make("msg_interrupted");

  const interruptedAt = (created: DateTime.Utc) =>
    SessionMessage.Idle.make({
      id,
      outcome: "interrupted",
      time: { created },
      type: "idle",
    });

  const before = DateTime.makeUnsafe(9);
  const after = DateTime.makeUnsafe(21);

  assert.equal(interruptedReview(review, [interruptedAt(before)]), false);
  assert.equal(interruptedReview(review, [interruptedAt(createdAt)]), true);
  assert.equal(interruptedReview(resumed, [interruptedAt(createdAt)]), false);
  assert.equal(interruptedReview(resumed, [interruptedAt(resumedAt)]), false);
  assert.equal(interruptedReview(resumed, [interruptedAt(after)]), true);
  assert.equal(interruptedReview({ ...resumed, halted: true }, []), true);
});

/** A path under the harness's temporary state root; the tests never touch anything else. */
const underState = (...parts: string[]) => {
  const file = path.join(state, ...parts);
  assert.ok(file.startsWith(state), "only the harness's state root");

  return file;
};

const intentFile = (session: string) =>
  underState(".bindings", `${encodeURIComponent(session)}.json`);

const writeIntent = (intent: BindingIntent) => {
  mkdirSync(underState(".bindings"), { recursive: true });
  writeFileSync(
    intentFile(intent.session),
    Schema.encodeSync(Schema.fromJsonString(BindingIntent))(intent)
  );
};

/** The stored custody and report fields a test reads. */
const StoredSchema = Schema.fromJsonString(
  Schema.Struct({
    abandoned: Schema.optional(Schema.Boolean),
    ownerSession: Schema.optional(Schema.String),
    reportedAt: Schema.optional(Schema.String),
    resumedAt: Schema.optional(Schema.String),
  })
);

/** The stored seal's custody and report fields, as written. */
const stored = (seal: string) =>
  Schema.decodeSync(StoredSchema)(
    readFileSync(underState(seal, "seal.json"), "utf-8")
  );

/** Seals a review for `session` and returns its id. */
const sealFor = async (h: Harness, session = "lead", input = {}) => {
  const sealed = await h.call(
    "directorate_seal",
    { target: { kind: "local" }, ...input },
    "directorate_liaison",
    session
  );

  return h.sealOf(sealed.content);
};

/** Waits, in real time and at most two seconds, while `check` holds. */
const whileTrue = async (check: () => boolean, tries = 400): Promise<void> => {
  if (tries > 0 && check()) {
    await delay(5);

    return whileTrue(check, tries - 1);
  }
};

const marker = (session: string) =>
  testWorld().entries.get(session)?.get("directorate-seal") ?? "";

test("a replacement stopped before its new review committed is cleaned away, never captured again, and the session's review stays", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const a = await sealFor(h);

  // As a crash mid-capture leaves it: the new review's directory without a committed record, and the intent.
  const proposed = SealIdSchema.make("directorate-20990101000000-a1a1a1");
  mkdirSync(underState(proposed));
  writeFileSync(underState(proposed, "diff.patch"), "partial");
  writeIntent(
    BindingIntent.make({
      kind: "replace",
      link: "none",
      priorOwner: SessionIdSchema.make(lead),
      priorSeal: SealIdSchema.make(a),
      proposed,
      session: SessionIdSchema.make(lead),
      version: 1,
    })
  );

  // The next activation's Binding for the session repairs it before the session's next start.
  const next = await reload(h);

  await assert.rejects(
    next.call("directorate_seal", { target: { kind: "local" } }),
    new RegExp(`already holds an active containment seal ${a}`, "u")
  );
  assert.equal(existsSync(underState(proposed)), false, "cleaned away");
  assert.equal(existsSync(intentFile(lead)), false, "the intent is gone");
  assert.equal(stored(a).reportedAt, undefined, "the session's review stays");
});

test("a replacement stopped after its new review committed finishes: the prior review is filed as abandoned and the marker moves", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const a = await sealFor(h);

  const b = await sealFor(h, "other");

  // As a crash right after the new review committed leaves it: sealed for this session, the prior not yet retired.
  const sealFile = underState(b, "seal.json");

  writeFileSync(
    sealFile,
    readFileSync(sealFile, "utf-8").replaceAll(h.S("other"), lead)
  );
  writeIntent(
    BindingIntent.make({
      kind: "replace",
      link: "none",
      priorOwner: SessionIdSchema.make(lead),
      priorSeal: SealIdSchema.make(a),
      proposed: SealIdSchema.make(b),
      session: SessionIdSchema.make(lead),
      version: 1,
    })
  );

  const next = await reload(h);

  await assert.rejects(
    next.call("directorate_seal", { target: { kind: "local" } }),
    new RegExp(`already holds an active containment seal ${b}`, "u")
  );
  assert.ok(stored(a).reportedAt, "the prior review was filed");
  assert.equal(stored(a).abandoned, true);
  assert.match(marker(lead), new RegExp(b, "u"));
  assert.equal(existsSync(intentFile(lead)), false, "the intent is gone");
});

test(
  "Binding finishes a replacement whose proposal exists only in the pair journal",
  { timeout: 10_000 },
  async ({ signal }) => {
    const directory = repo();
    const h = await harness(directory);
    const lead = h.S("lead");
    const prior = SealIdSchema.make(await sealFor(h));

    const proposed = bareSeal({
      description: "journal-only replacement",
      id: SealIdSchema.make("directorate-20990101000000-b3b3b3"),
      ownerSession: lead,
      // The located Binding intent is home, but Review boot must not adopt the proposal.
      repo: underState("foreign-checkout"),
    });

    const ledger = underState(proposed.id, "ledger.json");
    const seal = underState(proposed.id, "seal.json");
    const journal = underState(proposed.id, "commit.json");

    expectWarnings(
      /finishing the pair commit of \S+: [\s\S]*injected ledger rename stop/u
    );
    await runPromise(
      Effect.gen(function* stageJournal() {
        const real = yield* FileSystem.FileSystem;

        const stopped = FileSystem.FileSystem.of({
          ...real,
          rename: (from, to) =>
            to === ledger
              ? Effect.fail(
                  badArgument({
                    description: "injected ledger rename stop",
                    method: "rename",
                    module: "FileSystem",
                  })
                )
              : real.rename(from, to),
        });

        yield* Records.use((store) =>
          store.create(proposed.id, store.saveBoth(proposed, emptyLedger))
        ).pipe(
          Effect.provide(Records.layer),
          Effect.provideService(FileSystem.FileSystem, stopped)
        );
      }).pipe(
        Effect.provideService(StateRoot, state),
        Effect.provide(nodeLayer)
      )
    );
    const committed = readFileSync(journal, "utf-8");
    assert.equal(existsSync(seal), false, "no proposal seal.json at reload");
    assert.equal(
      existsSync(ledger),
      false,
      "no proposal ledger.json at reload"
    );

    writeIntent(
      BindingIntent.make({
        kind: "replace",
        link: "none",
        location: hostLocationKey(
          Schema.decodeSync(Location.Ref)({ directory })
        ),
        priorOwner: lead,
        priorSeal: prior,
        proposed: proposed.id,
        session: lead,
        version: 1,
      })
    );

    await reload(h);
    await settled(undefined, signal);

    assert.ok(
      stored(prior).reportedAt,
      "journal-only proposal must retire the prior review"
    );
    assert.equal(stored(prior).abandoned, true);
    assert.equal(sealIdIn(marker(lead)), proposed.id);
    assert.match(marker(lead), /journal-only replacement/u);
    assert.equal(
      existsSync(intentFile(lead)),
      false,
      "completed intent is cleared"
    );
    assert.equal(
      readFileSync(journal, "utf-8"),
      committed,
      "authoritative pair survives unchanged"
    );
    assert.equal(existsSync(seal), false, "Binding did not re-create the seal");
    assert.equal(
      existsSync(ledger),
      false,
      "Binding did not re-create the ledger"
    );
  }
);

test("a start whose caller cancels it before the new review commits changes nothing: the prior review stays, unfiled", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const a = await sealFor(h);

  const sealsBefore = readdirSync(state).filter((n) =>
    n.startsWith("directorate-")
  );

  // The start is held inside openOrTake, before its capture (it reads the session's record first).
  const entered = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  const cancel = Promise.withResolvers<null>();

  h.beforeGet(async (sessionID) => {
    if (sessionID === lead) {
      entered.resolve(null);
      await release.promise;
    }
  });

  const starting = h
    .call(
      "directorate_seal",
      { abandon: true, target: { kind: "local" } },
      "directorate_liaison",
      "lead",
      (effect) =>
        runPromise(
          Effect.raceFirst(
            effect,
            Effect.promise(() => cancel.promise).pipe(
              Effect.andThen(Effect.interrupt)
            )
          )
        )
    )
    .then(
      () => "answered",
      () => "cancelled"
    );

  await entered.promise;
  cancel.resolve(null);
  // The cancel reaches the Binding as its caller is interrupted; the caller returns once the Binding is idle again.
  await delay(50);
  h.beforeGet();
  release.resolve(null);
  assert.equal(await starting, "cancelled");

  // The Binding goes back to idle having written nothing: its intent is gone with it.
  await whileTrue(() => existsSync(intentFile(lead)));
  await delay(50);
  assert.equal(existsSync(intentFile(lead)), false, "the intent is gone");
  assert.equal(
    stored(a).reportedAt,
    undefined,
    "the prior review is not filed"
  );
  assert.match(marker(lead), new RegExp(a, "u"), "its marker stays");
  assert.deepEqual(
    readdirSync(state).filter((n) => n.startsWith("directorate-")),
    sealsBefore,
    "no new review"
  );
});

test("a takeover that fails after it committed still finishes: the review it replaces is filed and the marker moves", async () => {
  const h = await harness(repo());
  const s2 = h.S("s2");
  const a = await sealFor(h, "s1");
  const c = await sealFor(h, "s2");

  // The takeover commits through the door, then its summary reads the ledger, which can no longer be read.
  writeFileSync(underState(a, "ledger.json"), "{ not json");

  // Whatever the Liaison hears, what is on disk decides: the change committed, so it must go on to its end.
  const answered = await h
    .call(
      "directorate_seal",
      { abandon: true, resume: a },
      "directorate_liaison",
      "s2"
    )
    .then(
      () => true,
      () => false
    );

  assert.equal(stored(a).ownerSession, s2, "the takeover committed");
  assert.ok(
    stored(c).reportedAt,
    "the committed change went on: the review it replaces is filed"
  );
  assert.equal(stored(c).abandoned, true);
  assert.match(
    marker(s2),
    new RegExp(a, "u"),
    "the committed change went on: the marker moved"
  );
  assert.equal(existsSync(intentFile(s2)), false, "the change finished");
  assert.ok(answered, "the Liaison hears the takeover went through");
});

test("abandoning files the old review without erasing the new review's marker", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const a = await sealFor(h);

  const b = await sealFor(h, "lead", { abandon: true });

  // The old review's epilogue asks the session's Binding to clear the marker if it still names the old review: once the
  // Binding has applied that, after the change that wrote the new marker, the new marker still stands.
  await settled();

  assert.ok(stored(a).reportedAt);
  assert.match(
    marker(lead),
    new RegExp(b, "u"),
    "the new review's marker stays"
  );
  assert.doesNotMatch(marker(lead), new RegExp(a, "u"));
  assert.equal(existsSync(intentFile(lead)), false);
});

test("a takeover commits before the review it replaces is filed, and moves the marker", async () => {
  const h = await harness(repo());
  const s2 = h.S("s2");
  const a = await sealFor(h, "s1");

  const c = await sealFor(h, "s2");

  await h.call(
    "directorate_seal",
    { abandon: true, resume: a },
    "directorate_liaison",
    "s2"
  );

  const taken = stored(a);
  const replaced = stored(c);

  assert.equal(taken.ownerSession, s2);
  assert.ok(replaced.reportedAt);
  assert.equal(replaced.abandoned, true);
  assert.ok(
    Date.parse(String(replaced.reportedAt)) >=
      Date.parse(String(taken.resumedAt)),
    "new before old"
  );
  assert.match(marker(s2), new RegExp(a, "u"));
  assert.equal(existsSync(intentFile(s2)), false);
});

test("a marker the host refuses keeps a repair intent; the session's next Binding sets the marker and clears it", async () => {
  expectWarnings(/could not set the seal marker/u);

  const h = await harness(repo());
  const lead = h.S("lead");

  testWorld().failingEntries.add(lead);

  try {
    // The review commits and its caller hears so; only the marker is left undone.
    const a = await sealFor(h);

    assert.equal(marker(lead), "", "no marker yet");
    assert.ok(existsSync(intentFile(lead)), "the repair intent stays");
    assert.equal(stored(a).reportedAt, undefined);

    testWorld().failingEntries.delete(lead);

    // The next activation's boot repairs the Location's intents: the marker is set, and the intent goes.
    await reload(h);
    await whileTrue(() => existsSync(intentFile(lead)));

    assert.match(marker(lead), new RegExp(a, "u"));
    assert.equal(existsSync(intentFile(lead)), false, "the intent is gone");
  } finally {
    testWorld().failingEntries.delete(lead);
  }
});

test("boot repairs only its own Location's pending-binding intents: another Location's stays for its own activation", async () => {
  const dirA = repo();
  const { first, second } = await twoLocations(dirA, repo());
  const lead = first.S("lead");
  const a = await sealFor(first);
  const b = await sealFor(first, "other");

  const claims = await runPromise(
    processClaims.pipe(Effect.provide(writerCapabilities))
  );

  // As a crash in Location A right after its new review committed leaves it.
  const sealFile = underState(b, "seal.json");

  writeFileSync(
    sealFile,
    readFileSync(sealFile, "utf-8").replaceAll(first.S("other"), lead)
  );
  writeIntent(
    BindingIntent.make({
      kind: "replace",
      link: "none",
      location: hostLocationKey(
        Schema.decodeSync(Location.Ref)({ directory: dirA })
      ),
      priorOwner: SessionIdSchema.make(lead),
      priorSeal: SealIdSchema.make(a),
      proposed: SealIdSchema.make(b),
      session: SessionIdSchema.make(lead),
      version: 1,
    })
  );

  const key = bindingClaim(SessionIdSchema.make(lead));
  const before = await runPromise(claims.holderOf(key));

  // Location B reloads: its boot leaves A's intent alone, and never claims A's session's Binding (which A may still
  // hold, idle, from its own start).
  await reload(second);
  await settled();

  const after = await runPromise(claims.holderOf(key));

  assert.equal(
    after?.holder,
    before?.holder,
    "B never took A's session's Binding"
  );
  assert.ok(existsSync(intentFile(lead)), "A's intent stays for A");
  assert.equal(stored(a).reportedAt, undefined, "nothing was repaired from B");

  // Location A's own reload repairs it.
  await reload(first);
  await whileTrue(() => existsSync(intentFile(lead)));

  assert.ok(stored(a).reportedAt, "A filed the prior review");
  assert.equal(existsSync(intentFile(lead)), false, "the intent is gone");
});

const previousLatches = () => {
  const latches = new Map<RequestId, Deferred.Deferred<true>>();

  const latch = (requestId: RequestId) => {
    const found = latches.get(requestId);

    if (found) {
      return found;
    }

    const made = Deferred.makeUnsafe<true>();
    latches.set(requestId, made);

    return made;
  };

  return {
    checkCancelled: (requestId: RequestId | undefined) =>
      requestId === undefined
        ? Effect.void
        : Deferred.isDone(latch(requestId)).pipe(
            Effect.flatMap((cancelled) =>
              cancelled
                ? Effect.fail(
                    new StartCancelled({
                      message:
                        "The review was not started: its caller cancelled it before it committed.",
                    })
                  )
                : Effect.void
            )
          ),
    latch,
    release: (requestId: RequestId) =>
      Effect.sync(() => {
        latches.delete(requestId);
      }),
    trip: (requestId: RequestId) =>
      Deferred.succeed(latch(requestId), true).pipe(Effect.asVoid),
  };
};

const idA = RequestIdSchema.make("binding-a");
const idB = RequestIdSchema.make("binding-b");

const latchOperations = Arbitrary.schema(
  Schema.Array(
    Schema.Struct({
      first: Schema.Boolean,
      kind: Schema.Literals(["borrow", "check", "missing", "release", "trip"]),
    })
  ).check(Schema.isMaxLength(8))
);

const latchSchedule = Effect.fnUntraced(function* latchSchedule(
  latches: BindingCancellationLatches["Service"],
  operations: readonly {
    readonly first: boolean;
    readonly kind: "borrow" | "check" | "missing" | "release" | "trip";
  }[]
) {
  const borrowed = new Map<RequestId, Deferred.Deferred<true>>();
  const observed: (boolean | undefined)[] = [];

  for (const { first, kind } of operations) {
    const id = first ? idA : idB;

    if (kind === "borrow") {
      const current = latches.latch(id);
      observed.push(
        current === borrowed.get(id),
        yield* Deferred.isDone(current)
      );
      borrowed.set(id, current);
    } else if (kind === "check" || kind === "missing") {
      const exit = yield* Effect.exit(
        latches.checkCancelled(kind === "check" ? id : undefined)
      );

      observed.push(Exit.isSuccess(exit));
    } else if (kind === "release") {
      yield* latches.release(id);
    } else {
      yield* latches.trip(id);
    }
  }

  return observed;
});

test("activation latch extraction preserves borrow, trip, check and release on 10,000 fixed-seed schedules", async () => {
  await Effect.runPromise(
    checkLatches(
      latchOperations,
      (schedule) =>
        Effect.gen(function* compareLatchTables() {
          const right = yield* activationLatches;
          const previous = yield* latchSchedule(previousLatches(), schedule);
          const current = yield* latchSchedule(right, schedule);

          assert.deepEqual(current, previous);

          return true;
        }),
      { runs: 10_000, seed: 958_651 }
    )
  );
});
