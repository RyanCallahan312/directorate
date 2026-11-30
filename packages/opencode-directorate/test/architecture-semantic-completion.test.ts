import assert from "node:assert/strict";
import { test } from "node:test";

import {
  importedFrom,
  sourceRoot,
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
import { hookWrite } from "${importedFrom(observer, "feature/dispatch/events.ts")}";
import type { SealId } from "${importedFrom(observer, "seal/seal-id.ts")}";
import { Sessions } from "${importedFrom(observer, "seal/sessions.ts")}";
const unwrap = <A, E, R>({ settled }: { settled: Fx.Effect<A, E, R> }) => settled;
class Refused extends Data.TaggedError("CompletionProbeRefused")<{}> {}
declare const ready: boolean;
export const probe = (id: SealId) => Fx.gen(function* () { // summary: wait
  const sessions = yield* Sessions;
  const post = () => hookWrite(sessions, id, "completion probe", () => Fx.succeed({ out: undefined }));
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
});`,
};

const linesWith = (source: string, marker: string) =>
  source
    .split("\n")
    .flatMap((line, i) => (line.endsWith(marker) ? [i + 1] : []));

test("G5 distinguishes executing an actor wait from retaining a lazy completion", () => {
  const rows = withFixtures(fixtures, (project) =>
    actorWaits(
      project,
      sourceRoot,
      semanticFiles(project, sourceRoot),
      new Set(Object.keys(fixtures))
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
  }
});
