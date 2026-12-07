import { test } from "bun:test";
import assert from "node:assert/strict";

import { Location } from "@opencode/schema/location";
import {
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Schema,
} from "effect";

import { Actor, Liaison } from "../../src/agents/agent.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/host.ts";
import { SessionHints } from "../../src/platform/platform.ts";
import { journalFile } from "../../src/records/journal.ts";
import {
  CaptureArtifacts,
  RecordCreation,
  emptyLedger,
  Records,
  StateRoot,
} from "../../src/records/records.ts";
import { registerReport } from "../../src/report/filing.ts";
import { bindings } from "../../src/review/binding.ts";
import { reviewLayer } from "../../src/review/bureau.ts";
import { SessionMarkers } from "../../src/review/session-ports.ts";
import { sealIdIn } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { repo, settled } from "../harness.ts";
import {
  expectInterrupt,
  protocolContext,
  protocolTrace,
  runProtocol,
} from "../machine-protocol.ts";
import type { ReplyResult } from "../machine-protocol.ts";
import type { Checkpoints } from "../sync.ts";
import { checkpoints } from "../sync.ts";

const session = SessionIdSchema.make("ses_binding-schedule");
const liaison = Actor.make({ agent: Liaison.id, session });
const target = { kind: "local" } as const;

const cuts = [
  "reserved",
  "published",
  "marking",
  "none",
  "writing diff",
] as const;

const scheduledBinding = Effect.fnUntraced(function* scheduledBinding(
  sync: Checkpoints
) {
  const path = yield* Path.Path;
  const prepare = yield* sync.gate("capture directory reserved");
  const writing = yield* sync.gate("capture diff written");
  const publishing = yield* sync.gate("journal atomically published");
  const retiring = yield* sync.gate("before prior retirement");
  const marking = yield* sync.gate("put replacement marker");
  const comparedTwice = yield* sync.checkpoint("both old clears compared");
  const trace = protocolTrace();

  const location = yield* Schema.decodeEffect(Location.Ref)({
    directory: repo(),
  });

  let armed = false;
  let replacement: SealId | undefined;
  let marker: { key: string; value: string } | undefined;
  const compared: (SealId | undefined)[] = [];
  const removed: (SealId | undefined)[] = [];
  const markerId = () => (marker ? sealIdIn(marker.value) : undefined);

  const host = Host.of(
    // SAFETY: capture, retirement and marker operations only use these host ports.
    Object.assign(Object.create(null) as Host["Service"], {
      location,
      session: {
        get: () =>
          Effect.succeed({
            agent: Liaison.id,
            id: session,
            location,
            time: {},
          }),
        instructions: {
          entry: {
            list: () =>
              Effect.sync(() => {
                if (armed) {
                  compared.push(markerId());
                  sync.record("conditional clear read marker");

                  if (compared.length === 2) {
                    comparedTwice.reachUnsafe(true);
                  }
                }

                return marker ? [marker] : [];
              }),
            put: (entry: NonNullable<typeof marker>) =>
              (armed ? marking.enter : Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    marker = entry;
                    sync.record("marker installed");
                  })
                )
              ),
            remove: () =>
              Effect.sync(() => {
                removed.push(markerId());
                marker = undefined;
              }),
          },
        },
      },
    })
  );

  const platform = yield* protocolContext(host, trace);
  const fs = Context.get(platform, FileSystem.FileSystem);
  const root = Context.get(platform, StateRoot);

  const recordsLayer = Records.layer.pipe(
    Layer.provide(
      Layer.succeedContext(
        Context.add(platform, FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            fs
              .rename(from, to)
              .pipe(
                Effect.tap(() =>
                  replacement &&
                  path.dirname(to) === path.join(root, replacement) &&
                  path.basename(to) === journalFile
                    ? publishing.enter
                    : Effect.void
                )
              ),
        })
      )
    )
  );

  const records = yield* Layer.build(recordsLayer);
  const raw = Context.get(records, Records);
  const { create } = Context.get(records, RecordCreation);
  const artifacts = Context.get(records, CaptureArtifacts);

  const captureArtifacts = CaptureArtifacts.of({
    ...artifacts,
    writeDiff: (seal, text) =>
      artifacts
        .writeDiff(seal, text)
        .pipe(Effect.tap(() => (armed ? writing.enter : Effect.void))),
  });

  const creation = RecordCreation.of({
    create: (id, body) =>
      create(
        id,
        Effect.suspend(() => {
          if (!armed) {
            return body;
          }

          replacement = id;

          return prepare.enter.pipe(Effect.andThen(body));
        })
      ),
  });

  const context = Context.merge(platform, records).pipe(
    Context.add(RecordCreation, creation),
    Context.add(CaptureArtifacts, captureArtifacts)
  );

  const review = yield* Layer.build(
    reviewLayer.pipe(Layer.provide(Layer.succeedContext(context)))
  );

  const markers = Context.get(review, SessionMarkers);
  const hints = Context.get(platform, SessionHints);

  const binding = yield* Effect.gen(function* register() {
    const { abandon } = yield* registerReport();

    return yield* bindings((id, owner) =>
      retiring.enter.pipe(Effect.andThen(abandon(id, owner)))
    );
  }).pipe(Effect.provideContext(Context.merge(context, review)));

  const priorId = sealIdIn(yield* binding.start(liaison, { target }));
  assert.ok(priorId);
  const prior = yield* raw.load(priorId);
  assert.equal(markerId(), priorId);

  const assertPublished = Effect.fnUntraced(function* assertPublished(
    id: SealId
  ) {
    const pair = yield* raw.open(id);
    assert.equal(pair.seal.id, id);
    assert.equal(pair.seal.ownerSession, session);
    assert.deepEqual(pair.ledger, emptyLedger);
    assert.deepEqual(
      pair.ledger,
      yield* raw.loadLedger(id, { required: true })
    );

    return pair;
  });

  return {
    arm: Effect.sync(() => {
      armed = true;
    }),
    assertPublished,
    binding,
    compared,
    comparedTwice,
    fs,
    hint: hints.sealHint(session),
    markerId,
    marking,
    markers,
    prepare,
    prior,
    publishing,
    raw,
    release: Effect.all([
      prepare.release,
      writing.release,
      publishing.release,
      retiring.release,
      marking.release,
    ]),
    removed,
    replacement: () => replacement,
    retiring,
    trace,
    writing,
  };
});

const runSchedule = (seed: number, sync: Checkpoints) =>
  Effect.gen(function* exerciseSchedule() {
    const path = yield* Path.Path;
    const fixture = yield* scheduledBinding(sync);
    const cut = cuts[seed % cuts.length];
    const closeDuringPut = seed < cuts.length;

    const {
      binding,
      compared,
      comparedTwice,
      hint,
      markerId,
      markers,
      marking,
      prepare,
      prior,
      publishing,
      raw,
      retiring,
      trace,
      writing,
    } = fixture;

    yield* Effect.gen(function* replace() {
      yield* fixture.arm;

      const start = yield* binding
        .start(liaison, { abandon: true, target })
        .pipe(Effect.forkChild({ startImmediately: true }));

      yield* sync.watchdog(prepare.name, prepare.entered);
      const next = fixture.replacement();
      assert.ok(next);
      const request = trace.events.findLast((event) => event.kind === "open");
      assert.ok(request);

      const reply = sync.watchdog(
        "replacement reply attempt",
        trace.until(
          (event): event is ReplyResult =>
            event.kind === "result" && event.id === request.id
        )
      );

      const interrupt = Effect.gen(function* interruptCaller() {
        yield* Fiber.interrupt(start);
        expectInterrupt(yield* Fiber.await(start));
        sync.record("caller interrupted");
      });

      assert.equal(yield* raw.find(next), undefined);
      assert.equal((yield* raw.load(prior.id)).reportedAt, undefined);
      assert.equal(yield* hint, prior.id);

      if (cut !== "reserved") {
        yield* prepare.release;
        yield* sync.watchdog(writing.name, writing.entered);
      }

      if (cut === "reserved" || cut === "writing diff") {
        yield* interrupt;
        yield* prepare.release;
        yield* writing.release;
        assert.equal((yield* reply).accepted, false);
        assert.equal(yield* retiring.isEntered, false);
        assert.equal(yield* publishing.isEntered, false);
        assert.equal(
          yield* fixture.fs.exists(path.join(raw.root, next)),
          false
        );
        assert.equal((yield* raw.load(prior.id)).reportedAt, undefined);
        assert.equal(markerId(), prior.id);
        assert.equal(yield* hint, prior.id);

        return;
      }

      yield* writing.release;
      yield* sync.watchdog(publishing.name, publishing.entered);
      assert.equal(
        yield* fixture.fs.exists(path.join(raw.root, next, "seal.json")),
        false
      );
      assert.equal(
        yield* fixture.fs.exists(path.join(raw.root, next, "ledger.json")),
        false
      );
      const published = yield* fixture.assertPublished(next);
      assert.equal(yield* retiring.isEntered, false);
      assert.equal((yield* raw.load(prior.id)).reportedAt, undefined);
      assert.equal(yield* hint, prior.id);
      assert.equal(markerId(), prior.id);
      assert.equal(start.pollUnsafe(), undefined);
      sync.record(
        "reader saw complete pair from journal before retirement and binding adoption"
      );

      if (cut === "published") {
        yield* interrupt;
      }

      yield* publishing.release;
      yield* sync.watchdog(retiring.name, retiring.entered);
      const committed = yield* fixture.assertPublished(next);
      assert.deepEqual(committed.seal, published.seal);
      assert.deepEqual(committed.ledger, published.ledger);
      assert.equal((yield* raw.load(prior.id)).reportedAt, undefined);
      assert.equal(yield* hint, prior.id);
      sync.record("reader saw committed pair before prior retirement");
      yield* retiring.release;
      yield* sync.watchdog(marking.name, marking.entered);
      assert.ok((yield* raw.load(prior.id)).reportedAt);
      assert.equal(yield* hint, next);
      assert.equal(markerId(), prior.id);
      assert.deepEqual(compared, []);

      if (cut === "marking") {
        yield* interrupt;
      }

      if (closeDuringPut) {
        yield* markers.close(prior);
        sync.record("repeated old close while replacement marker put was held");
      }

      yield* marking.release;
      assert.equal((yield* reply).accepted, cut === "none");

      if (!closeDuringPut) {
        yield* markers.close(prior);
        sync.record("repeated old close after replacement marker installation");
      }

      yield* comparedTwice.awaitBounded();
      yield* sync.watchdog(
        "Binding finished both clears",
        Effect.promise((signal) => settled(undefined, signal))
      );
      assert.deepEqual(compared, [next, next]);
      assert.deepEqual(fixture.removed, []);
      assert.equal(markerId(), next);
      assert.equal(yield* hint, next);
      assert.ok((yield* raw.load(prior.id)).reportedAt);
      const applied = yield* fixture.assertPublished(next);
      assert.deepEqual(applied.seal, published.seal);
      assert.deepEqual(applied.ledger, published.ledger);
      assert.equal(
        yield* fixture.fs.exists(path.join(raw.root, next, journalFile)),
        false
      );

      if (cut === "none") {
        assert.equal(sealIdIn(yield* Fiber.join(start)), next);
      }
    }).pipe(Effect.ensuring(fixture.release));
  });

for (const seed of [0, 1, 2, 3, 4, 6, 7, 8]) {
  test(
    `Binding lifecycle schedule seed ${seed}`,
    { timeout: 15_000 },
    async () => {
      let snapshot: Checkpoints["snapshot"] | undefined;

      try {
        await runProtocol(
          Effect.gen(function* scenario() {
            const sync = yield* checkpoints;
            ({ snapshot } = sync);
            yield* runSchedule(seed, sync);
          })
        );
      } catch (error) {
        throw new Error(
          `Binding lifecycle seed ${seed}\n` +
            `replay: bun run --cwd packages/opencode-directorate test:file ./test/machine-checks/machine-protocol.test.ts -t 'Binding lifecycle schedule seed ${seed}'\n` +
            `trace: ${JSON.stringify(snapshot?.())}`,
          { cause: error }
        );
      }
    }
  );
}
