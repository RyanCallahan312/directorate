import { Config, Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Resolve Apple's Git launcher once for the thousands of Git calls in a full suite. */
export const testPath = Effect.gen(function* testPath() {
  const original = yield* Config.String("PATH");

  if (process.platform !== "darwin") {
    return original;
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const selected = yield* spawner
    .string(ChildProcess.make("/usr/bin/which", ["git"], { extendEnv: true }))
    .pipe(Effect.orElseSucceed(() => ""));

  const path = yield* Path.Path;

  if (path.normalize(selected.trim()) !== "/usr/bin/git") {
    return original;
  }

  const located = yield* spawner
    .string(
      ChildProcess.make("/usr/bin/xcrun", ["--find", "git"], {
        extendEnv: true,
      })
    )
    .pipe(Effect.orElseSucceed(() => ""));

  const binary = located.trim();

  if (!path.isAbsolute(binary)) {
    return original;
  }

  const fallback = original
    .split(":")
    .flatMap((dir) =>
      path.resolve(dir) === "/usr/bin" ? [path.dirname(binary), dir] : [dir]
    )
    .join(":");

  const dash = yield* spawner
    .exitCode(ChildProcess.make("/bin/test", ["-x", "/bin/dash"]))
    .pipe(Effect.orElseSucceed(() => 1));

  if (dash !== 0) {
    return fallback;
  }

  const fs = yield* FileSystem.FileSystem;

  const shimDir = path.resolve(
    yield* fs.makeTempDirectoryScoped({ prefix: "directorate-ci-git-" })
  );

  if (shimDir.includes(":")) {
    return fallback;
  }

  const quotedBinary = `'${binary.replaceAll("'", "'\\''")}'`;

  // Exec the real path so Git finds its resources, without promoting sibling tools.
  yield* fs.writeFileString(
    path.join(shimDir, "git"),
    `#!/bin/dash\nexec ${quotedBinary} "$@"\n`,
    { mode: 0o700 }
  );

  return `${shimDir}:${fallback}`;
}).pipe(Effect.withSpan("Directorate.testPath"));
