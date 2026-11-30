import assert from "node:assert/strict";
import { test } from "node:test";

import { isCallExpression, isYieldExpression } from "typescript/unstable/ast";

import { capabilityAnchors } from "./architecture-semantic-capabilities.ts";
import {
  importedFrom,
  source,
  sourceRoot,
  substitute,
  withFixtures,
} from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { actorWaits } from "./architecture-semantic-waits.ts";

const review = "workflow/review/completion-review-probe.ts";
const observer = "workflow/review/observer/completion-observer-probe.ts";

const fixtures = {
  [review]: `import { Effect as Fx, Fiber as Fib, Function as Fn, pipe as flow } from "effect";
import { join as finish, joinAll as finishAll } from "effect/Fiber";
import { Mailroom } from "${importedFrom(review, "platform/mailroom.ts")}";
import type { Seal } from "${importedFrom(review, "seal/record.ts")}";
import type { registerShip } from "${importedFrom(review, "workflow/ship/office.ts")}";
type Ship = Fx.Success<ReturnType<typeof registerShip>>;
declare const unknownTransform: <A>(value: A) => A;
declare const fake: { join: typeof Fib.join; all: typeof Fx.all; pipe: typeof flow };
export const probe = (ship: Ship, seal: Seal) => Fx.gen(function* () { // summary: wait
  const room = yield* Mailroom;
  const unusedWait = ship.sealed(seal);
  void Fx.void.pipe(Fx.tap(() => ship.sealed(seal)));
  yield* unusedWait.pipe(() => Fx.void);
  const detached = yield* room.detach(unusedWait); // notify
  const forked = yield* Fx.forkDetach(unusedWait); // notify
  void Fib.join(detached);
  yield* fake.join(forked);
  yield* fake.all({ work: unusedWait });
  yield* fake.pipe(unusedWait, Fx.asVoid);
  const retained = yield* Fx.void.pipe(Fx.map(() => ship.sealed(seal)));
  void retained;
  yield* Fx.void.pipe(Fx.tap(() => ship.sealed(seal))); // tap: wait
  yield* Fx.void.pipe(Fx.ensuring(unusedWait)); // finalizer: wait
  yield* unusedWait.pipe(Fx.ensuring(Fx.void)); // ensuring: wait
  yield* ship.sealed(seal); yield* ship.sealed(seal); // same line: wait
  yield* Fx.all({ work: unusedWait, inert: Fx.void }); // record: wait
  yield* flow(unusedWait, Fx.timeoutOption("1 second")); // pipe import: wait
  yield* Fn.pipe(unusedWait, Fx.timeoutOption("1 second")); // pipe namespace: wait
  yield* unusedWait.pipe(unknownTransform); // opaque transform: wait
  yield* Fx.race(finish(detached), Fx.void); // race: wait
  yield* Fib.await(detached); // single await: wait
  yield* Fib.join(detached).pipe(Fx.ignore({ log: "Debug" })); // ignored result: wait
  const group = [detached, forked];
  yield* Fib.awaitAll(group); // await group: wait
  yield* finishAll(group); // join group: wait
});`,
  [observer]: `import { Data, Effect as Fx } from "effect";
import { hookWrite } from "${importedFrom(observer, "feature/dispatch/post.ts")}";
import type { CallId } from "${importedFrom(observer, "platform/host-id.ts")}";
import type { SealId } from "${importedFrom(observer, "seal/seal-id.ts")}";
import { BackgroundWrite } from "${importedFrom(observer, "seal/door.ts")}";
import { LaunchOrigins, ReviewDoor, ReviewReconciliation } from "${importedFrom(observer, "seal/sessions.ts")}";
const unwrap = <A, E, R>({ settled }: { settled: Fx.Effect<A, E, R> }) => settled;
class Refused extends Data.TaggedError("CompletionProbeRefused")<{}> {}
declare const ready: boolean;
export const probe = (id: SealId, call: CallId) => Fx.gen(function* () { // summary: wait
  const door = yield* ReviewDoor;
  const recovery = yield* ReviewReconciliation;
  const ports = { post: door.post, reconcile: recovery.reconcile };
  const post = () => hookWrite(ports, id, "completion probe", () => Fx.succeed({ out: undefined }));
  const unusedPost = post();
  void unusedPost;
  yield* post().pipe(Fx.tap(() => Fx.void)); // notify
  const retained = yield* post().pipe(Fx.map(({ settled }) => settled)); // notify
  void retained;
  const flaky: Fx.Effect<Fx.Success<ReturnType<typeof post>>, Refused> = ready ? post() : Fx.fail(new Refused());
  const handled = yield* flaky.pipe(Fx.catchTag("CompletionProbeRefused", () => Fx.die("closed"))); // notify
  yield* handled.settled; // catchTag: wait
  const tapped = yield* post().pipe(Fx.tap(() => Fx.void)); // notify
  yield* tapped.settled; // preserving tap: wait
  const boxed = yield* post().pipe(Fx.map((receipt) => ({ done: receipt.settled }))); // notify
  yield* boxed.done; // mapped record: wait
  const unwrapped = yield* post().pipe(Fx.map(unwrap)); // notify
  yield* unwrapped; // destructured parameter: wait
  const { done: renamed } = yield* post().pipe(Fx.map(({ settled }) => ({ done: settled }))); // notify
  yield* renamed; // destructured variable: wait
  const ordinary = { takeOrigin: (_call: CallId) => Fx.void };
  yield* ordinary.takeOrigin(call);
  const origins = yield* LaunchOrigins;
  yield* origins.takeOrigin(call).pipe(Fx.asVoid); // takeOrigin: wait
  yield* origins.takeOrigin(call); // narrow launch port: wait
  yield* Fx.forEach([call], origins.takeOrigin); // launch callback: wait
  yield* recovery.reconcile(id); // notify
  const retainedCallback = Fx.forEach([id], recovery.reconcile);
  const retainedEffect = yield* Fx.succeed(retainedCallback); // no edge
  void retainedEffect;
  void Fx.forEach([id], (key) => recovery.reconcile(key)); // no edge
  const lookalike = { reconcile: (_id: SealId) => Fx.void };
  yield* Fx.forEach([id], lookalike.reconcile); // no edge
  yield* Fx.forEach([id], recovery.reconcile); // notify
  const posted = yield* door.post(id, BackgroundWrite.make({}), () => Fx.succeed({ out: true }), () => Fx.void); // notify
  const unusedCompletion = posted.afterHandled; // no edge
  void unusedCompletion;
  yield* posted.afterHandled; // narrow posted completion: wait
  yield* posted.settled; // narrow posted completion: wait
  yield* door.mutate(id, BackgroundWrite.make({}), () => Fx.succeed({ out: true })); // narrow door: wait
});`,
};

const linesWith = (text: string, marker: string) =>
  text.split("\n").flatMap((line, i) => (line.endsWith(marker) ? [i + 1] : []));

test("G5 distinguishes executing an actor wait from retaining a lazy completion", () => {
  const rows = withFixtures(fixtures, (project) =>
    actorWaits(
      project,
      sourceRoot,
      semanticFiles(project, sourceRoot),
      new Set(Object.keys(fixtures))
    )
  );

  const [twice] = linesWith(fixtures[review], "// same line: wait");

  const columns = rows
    .filter((row) => row.file === review && row.line === twice && !row.allowed)
    .map(({ column }) => column)
    .toSorted((a, b) => a - b);

  assert.deepEqual(columns, [10, 36]);
  assert.ok(
    rows.some(
      (row) =>
        row.file === observer && row.operation === "takeOrigin" && !row.allowed
    )
  );

  for (const [file, fixture] of Object.entries(fixtures)) {
    const destination = file === review ? "ship" : "review";

    const seen = rows.filter(
      (row) => row.file === file && row.destination === destination
    );

    const forbidden = seen.filter((row) => !row.allowed);

    const notifications = seen.filter(
      (row) => row.allowed && row.mode === "notify"
    );

    assert.deepEqual(
      [...new Set(forbidden.map(({ line }) => line))].toSorted((a, b) => a - b),
      linesWith(fixture, ": wait"),
      file
    );

    for (const line of linesWith(fixture, "// notify")) {
      assert.ok(
        notifications.some((row) => row.line === line),
        `${file}:${line}`
      );
    }

    for (const line of linesWith(fixture, "// no edge")) {
      assert.ok(!seen.some((row) => row.line === line), `${file}:${line}`);
    }
  }
});

test("G5 follows afterHandled only when the caller runs the posted completion", () => {
  const file = "workflow/review/observer/after-handled-probe.ts";

  const probe = `import { Effect } from "effect";
declare const queue: { readonly post: () => Effect.Effect<{ readonly afterHandled: Effect.Effect<void> }> };
export const observe = Effect.gen(function* () {
  const receipt = yield* Effect.flatMap(Effect.void, queue.post); // notify
  const completion = receipt.afterHandled;
  yield* Effect.void;
  yield* completion.pipe(Effect.timeoutOption("2 seconds")); // wait
});`;

  const rows = withFixtures({ [file]: probe }, (project) =>
    actorWaits(
      project,
      sourceRoot,
      semanticFiles(project, sourceRoot),
      new Set([file]),
      [
        ...capabilityAnchors,
        { destination: "review", mode: "post", names: ["post"], paths: [file] },
      ]
    ).filter((row) => row.file === file && row.destination === "review")
  );

  assert.deepEqual(
    rows.map(({ line, mode, allowed }) => [line, mode, allowed]),
    [
      [linesWith(probe, "// notify")[0], "notify", true],
      [linesWith(probe, "// wait")[0], "wait", false],
    ]
  );
});

test("G5 follows the installed host and Station callbacks, not lookalike registrations", () => {
  const office = "workflow/ship/office.ts";
  const idle = '\n    yield* host.session.hook(\n      "experimental.idle",';
  const station = "platform/station/tap-shares.ts";
  const root = "index.ts";

  withFixtures(
    {
      [office]: substitute(
        substitute(
          source(office),
          "yield* idle(event);",
          "yield* mailroom.detach(idle(event));"
        ),
        idle,
        `
    const ordinary = { hook: (_name: string, _handler: unknown) => Effect.void };
    yield* ordinary.hook("experimental.idle", idle);
    const dormant = host.session.hook("experimental.idle", idle);
    void dormant;
${idle}`
      ),
      [root]: substitute(
        source(root),
        "onSome: ({ data }) => ship.reconcile(data.sessionID),",
        `onSome: ({ data }) => isSessionEvent(event)
                ? ship.sessionEvent(event).pipe(Effect.andThen(ship.reconcile(data.sessionID)), ignore("missed share probe"))
                : ship.reconcile(data.sessionID),`
      ),
    },
    (project) => {
      const files = semanticFiles(project, sourceRoot);
      const observed = new Set<string>();
      const rows = actorWaits(project, sourceRoot, files, observed);

      const trace = (wire: string) =>
        rows
          .filter((row) => row.wire === wire)
          .map(({ caller, destination, insideActor, mode, operation }) => [
            caller,
            destination,
            insideActor,
            mode,
            operation,
          ])
          .toSorted();

      assert.deepEqual(trace("host.shipIdle"), [
        ["external", "ship", false, "notify", "observe"],
      ]);
      assert.deepEqual(trace("host.shipContext"), [
        ["external", "ship", false, "wait", "observe"],
      ]);
      assert.deepEqual(trace("station.missed"), [
        ["station", "review", true, "notify", "reconcile"],
        ["station", "ship", true, "notify", "sessionEvent"],
        ["station", "ship", true, "notify", "tell"],
      ]);

      const withoutCall = (
        file: string,
        expression: string,
        argument?: string
      ) =>
        files.map((entry) =>
          entry.source.fileName === `${sourceRoot}/${file}`
            ? {
                ...entry,
                nodes: entry.nodes.filter(
                  (node) =>
                    !isCallExpression(node) ||
                    node.expression.getText(entry.source) !== expression ||
                    (argument !== undefined &&
                      (!isYieldExpression(node.parent) ||
                        node.arguments[0]?.getText(entry.source) !== argument))
                ),
              }
            : entry
        );

      assert.throws(
        () =>
          actorWaits(
            project,
            sourceRoot,
            withoutCall(office, "host.session.hook", '"experimental.idle"'),
            observed
          ),
        /Missing G5 wire installation: host\.shipIdle/u
      );
      assert.throws(
        () =>
          actorWaits(
            project,
            sourceRoot,
            withoutCall(station, "missed"),
            observed
          ),
        /Expected one executed G5 consumer for station\.missed/u
      );
    }
  );
});
