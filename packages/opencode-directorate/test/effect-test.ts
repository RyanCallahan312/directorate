import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Order, Path, Predicate } from "effect";
import type { Scope } from "effect";

import { nodeProcessIdentity } from "#platform/process-identity.ts";
import type { ProcessIdentity } from "#platform/process-identity.ts";

import { testFailure } from "./host-failure.ts";
import { runPromise } from "./logs.ts";

export { makeScratchDir } from "./scratch.ts";

export const testPlatformLayer = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
  nodeProcessIdentity
);

export type TestPlatformServices =
  | FileSystem.FileSystem
  | Path.Path
  | ProcessIdentity;

type ScopedTestServices = TestPlatformServices | Scope.Scope;

type TestBody<A, R = never> = () => Generator<
  Effect.Effect<unknown, unknown, R | ScopedTestServices>,
  A,
  never
>;

const testProgram = <A, E, R>(
  body: () => Generator<Effect.Effect<unknown, E, R>, A, never>
) => Effect.mapError(Effect.gen(body), testFailure);

export const runScoped = async <A, E>(
  effect: Effect.Effect<A, E, ScopedTestServices>
): Promise<A> =>
  await runPromise(
    effect.pipe(Effect.scoped, Effect.provide(testPlatformLayer))
  );

export const scopedTest =
  <A>(body: TestBody<A>) =>
  async (): Promise<A> =>
    await runScoped(testProgram(body));

type TestLayer<R, E> = Layer.Layer<R, E, TestPlatformServices>;

export const scopedTestWith =
  <R, LE>(layer: TestLayer<R, LE>) =>
  <A>(body: TestBody<A, R>) =>
  async (): Promise<A> =>
    await runPromise(
      testProgram(body).pipe(
        Effect.scoped,
        Effect.provide(layer.pipe(Layer.provideMerge(testPlatformLayer)))
      )
    );

export const writeText = Effect.fnUntraced(function* writeText(
  file: string,
  content: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, content);
});

export const writeBytes = Effect.fnUntraced(function* writeBytes(
  file: string,
  bytes: Uint8Array
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFile(file, bytes);
});

export const readText = Effect.fnUntraced(function* readText(file: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(file);
});

export const writeTree = Effect.fnUntraced(function* writeTree(
  root: string,
  files: Readonly<Record<string, string | Uint8Array>>
) {
  const path = yield* Path.Path;

  const entries = Object.entries(files).toSorted(([left], [right]) =>
    Order.String(left, right)
  );

  for (const [relative, content] of entries) {
    const file = path.join(root, relative);

    yield* Predicate.isString(content)
      ? writeText(file, content)
      : writeBytes(file, content);
  }
});
