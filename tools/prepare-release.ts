import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, readdir } from "node:fs/promises";
import path from "node:path";

import { Effect, Schema } from "effect";

import workspace from "../package.json" with { type: "json" };
import pkg from "../packages/opencode-directorate/package.json" with { type: "json" };
import { platform } from "../packages/opencode-directorate/test/ci/run.ts";
import {
  assertInstalledArtifact,
  readPackageArtifact,
  registry,
  verifyArtifactEntrypoints,
} from "../packages/opencode-directorate/test/package-artifact.ts";
import {
  candidateOpenCode,
  installFreshConsumer,
  nativeHostPackage,
  releaseSandbox,
} from "../packages/opencode-directorate/test/package-fixtures/fresh-consumer.ts";
import type { FreshConsumer } from "../packages/opencode-directorate/test/package-fixtures/fresh-consumer.ts";
import {
  inheritSync,
  runAsync,
} from "../packages/opencode-directorate/test/process.ts";
import {
  resolveReleasePython,
  runRealHostRelease,
} from "../packages/opencode-directorate/test/real-host-release.ts";

const root = path.resolve(import.meta.dirname, "..");
const packageRoot = path.join(root, "packages/opencode-directorate");

const stageNames = [
  "ci",
  "pack",
  "fresh-install",
  "real-host",
  "entrypoints",
] as const;

const Versions = Schema.Struct({
  bun: Schema.String,
  dependencies: Schema.Record(Schema.String, Schema.String),
  openCode: Schema.String,
  package: Schema.String,
});

const GitSha = Schema.String.check(
  Schema.isPattern(/^(?:[\da-f]{40}|[\da-f]{64})$/u)
);

const TarballSha = Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u));

const bindingFields = {
  sourceSha: GitSha,
  tarball: Schema.String,
  tarballSha256: TarballSha,
  versions: Versions,
};

const Stage = Schema.Struct({
  ...bindingFields,
  name: Schema.Literals(stageNames),
  status: Schema.Literal("passed"),
});

const ReceiptSchema = Schema.Struct({
  ...bindingFields,
  registry: Schema.Literal(registry),
  stages: Schema.Array(Stage),
  version: Schema.Literal("directorate-release-v1"),
});

type Receipt = typeof ReceiptSchema.Type;

type Outcome = "passed" | "skipped" | "failed";

type StageReporter = (name: typeof Stage.Type.name) => void;

type Awaitable<A> = Promise<A> | A;

interface ReleaseReader {
  readonly cleanSource: () => Awaitable<string>;
  readonly digest: (tarball: string) => Awaitable<string>;
}

interface ReleaseRunner<Artifact, Consumer> extends ReleaseReader {
  readonly ci: (sourceSha: string) => Awaitable<Outcome>;
  readonly pack: () => Awaitable<{
    readonly artifact: Artifact;
    readonly tarball: string;
    readonly sha256: string;
  }>;
  readonly install: (
    tarball: string,
    artifact: Artifact
  ) => Awaitable<{
    readonly consumer: Consumer;
    readonly outcome: Outcome;
  }>;
  readonly host: (consumer: Consumer) => Awaitable<{
    readonly host: string;
    readonly smoke: () => Awaitable<Outcome>;
  }>;
  readonly entrypoints: (
    consumer: Consumer,
    artifact: Artifact
  ) => Awaitable<Outcome>;
}

const assertOutcome = (stage: string, outcome: Outcome) => {
  assert.equal(
    outcome,
    "passed",
    `Required release stage ${stage}: ${outcome}`
  );
};

const assertSource = async (reader: ReleaseReader, expected: string) => {
  const source = await reader.cleanSource();
  assert.equal(source, expected, "Release source SHA changed");
};

const assertTarball = async (
  reader: ReleaseReader,
  tarball: string,
  digest: string
) => {
  assert.ok(
    path.isAbsolute(tarball) && tarball.endsWith(".tgz"),
    "Release tarball path must be an absolute .tgz path"
  );
  assert.equal(
    await reader.digest(tarball),
    digest,
    "Release tarball SHA-256 changed"
  );
};

export const qualifyRelease = async <Artifact, Consumer>(
  runner: ReleaseRunner<Artifact, Consumer>,
  versions: typeof Versions.Type,
  report: StageReporter
): Promise<Receipt> => {
  const sourceSha = await runner.cleanSource();
  const stages: (typeof Stage.Type)[] = [];
  assertOutcome("ci", await runner.ci(sourceSha));
  await assertSource(runner, sourceSha);
  const { artifact, tarball, sha256: tarballSha256 } = await runner.pack();

  const binding = { sourceSha, tarball, tarballSha256, versions };

  const check = async () => {
    await assertTarball(runner, tarball, tarballSha256);
    await assertSource(runner, sourceSha);
  };

  const stagePassed = (name: typeof Stage.Type.name) => {
    stages.push({ ...binding, name, status: "passed" });
    report(name);
  };

  await check();
  stagePassed("ci");
  stagePassed("pack");

  const { consumer, outcome } = await runner.install(tarball, artifact);
  assertOutcome("fresh-install", outcome);
  await check();
  stagePassed("fresh-install");

  const { host, smoke } = await runner.host(consumer);
  assert.equal(host, versions.openCode, "Wrong OpenCode host version");
  await check();
  assertOutcome("real-host", await smoke());
  await check();
  stagePassed("real-host");

  assertOutcome("entrypoints", await runner.entrypoints(consumer, artifact));
  await check();
  stagePassed("entrypoints");

  return Schema.decodeSync(ReceiptSchema)({
    ...binding,
    registry,
    stages,
    version: "directorate-release-v1",
  });
};

export const publishVerifiedRelease = async (
  receipt: Receipt,
  versions: typeof Versions.Type,
  reader: ReleaseReader,
  publish: (tarball: string) => Awaitable<void>
) => {
  const { sourceSha, stages, tarball, tarballSha256 } = receipt;
  assert.deepEqual(
    receipt.versions,
    versions,
    "Wrong OpenCode host or dependency versions in the receipt"
  );
  assert.deepEqual(
    stages.map(({ name }) => name),
    stageNames,
    "Release receipt is missing a required stage or is out of order"
  );

  const binding = { sourceSha, tarball, tarballSha256, versions };

  for (const { name, status, ...recorded } of stages) {
    assert.equal(status, "passed", `Required release stage ${name}`);
    assert.deepEqual(
      recorded,
      binding,
      `Wrong artifact or source binding in ${name}`
    );
  }

  await assertSource(reader, sourceSha);
  await assertTarball(reader, tarball, tarballSha256);
  await publish(tarball);
};

export const cleanSource = async () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
  );

  const git = async (args: readonly string[]) => {
    const result = await runAsync(["git", ...args], {
      cwd: root,
      env,
      timeout: 10_000,
    });

    assert.equal(result.stderr, "");

    return result.stdout;
  };

  const status = await git([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);

  assert.equal(status, "", `Release requires a clean Git tree:\n${status}`);

  const ignored = await git([
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--",
    "packages/opencode-directorate/src",
    "packages/opencode-directorate/agents",
    "packages/opencode-directorate/gui",
    "packages/opencode-directorate/skills",
  ]);

  assert.equal(
    ignored,
    "",
    `Ignored files under packed source or assets:\n${ignored}`
  );

  const indexed = await git(["ls-files", "-v"]);
  assert.ok(
    indexed.split("\n").every((line) => line === "" || line.startsWith("H ")),
    "Release cannot verify index entries marked assume-unchanged or skip-worktree"
  );

  const sha = await git(["rev-parse", "HEAD"]);

  return sha.trim();
};

const digest = async (tarball: string) => {
  assert.equal(
    await realpath(tarball),
    tarball,
    "Tarball path must refer directly to the file"
  );

  return new Bun.CryptoHasher("sha256")
    .update(await Bun.file(tarball).bytes())
    .digest("hex");
};

const releaseVersions = () => {
  const host = nativeHostPackage();

  const dependencies = {
    "@effect/platform-node": workspace.catalog["@effect/platform-node"],
    "@effect/platform-node-shared":
      workspace.catalog["@effect/platform-node-shared"],
    "@opencode/plugin": candidateOpenCode,
    "@opencode/schema": workspace.catalog["@opencode/schema"],
    "@types/node": workspace.catalog["@types/node"],
    "@xstate/effect": workspace.catalog["@xstate/effect"],
    [host]: candidateOpenCode,
    effect: workspace.catalog.effect,
    "jsonc-parser": pkg.dependencies["jsonc-parser"],
    "solid-js": workspace.catalog["solid-js"],
    tsrs: workspace.catalog.tsrs,
    xstate: workspace.catalog.xstate,
  };

  assert.equal(
    `bun@${Bun.version}`,
    workspace.packageManager,
    "Run the pinned Bun release"
  );

  return {
    bun: Bun.version,
    dependencies,
    openCode: candidateOpenCode,
    package: pkg.version,
  };
};

const packOnce = async (out: string) => {
  const packed = await runAsync(
    [process.execPath, "pm", "pack", "--destination", out],
    {
      cwd: packageRoot,
      env: { ...process.env, NODE_OPTIONS: undefined },
      timeout: 120_000,
    }
  );

  assert.equal(
    packed.stderr,
    `$ bun run build\n$ ${pkg.scripts.build}\n`,
    "Bun pack must run prepack and both client builds without diagnostics"
  );
  const files = await readdir(out);
  const [archive] = files;
  assert.ok(
    files.length === 1 &&
      archive !== undefined &&
      archive !== "" &&
      archive.endsWith(".tgz"),
    "Expected exactly one packed tarball"
  );
  const tarball = path.join(out, archive);
  const artifact = await readPackageArtifact(tarball);
  assert.equal(artifact.manifest.version, pkg.version);
  await chmod(tarball, 0o444);

  console.log(`Packed ${tarball}`);

  return { artifact, sha256: artifact.sha256, tarball };
};

type PackedArtifact = Awaited<ReturnType<typeof readPackageArtifact>>;

const liveRunner = (
  sandbox: string,
  out: string,
  python: string,
  versions: typeof Versions.Type
): ReleaseRunner<PackedArtifact, FreshConsumer> => ({
  ci: (sha) =>
    inheritSync([process.execPath, "run", "ci", "--release-source", sha], {
      cwd: root,
    }) === 0
      ? "passed"
      : "failed",
  cleanSource,
  digest,
  entrypoints: async (consumer, artifact) => {
    await assertInstalledArtifact(artifact, consumer.directory);
    await verifyArtifactEntrypoints(consumer, artifact.manifest);
    await assertInstalledArtifact(artifact, consumer.directory);

    return "passed" as const;
  },
  host: async (consumer) => {
    const { host, smoke } = await runRealHostRelease(consumer, python);

    return {
      host,
      smoke: async () => {
        await smoke();

        return "passed" as const;
      },
    };
  },
  install: async (tarball, artifact) => {
    const consumer = await installFreshConsumer(sandbox, tarball, artifact);
    assert.deepEqual(consumer.pins, versions.dependencies);

    return { consumer, outcome: "passed" };
  },
  pack: async () => await packOnce(out),
});

class QualificationFailed extends Schema.TaggedError<
  QualificationFailed,
  { readonly brand: unique symbol }
>()("QualificationFailed", { cause: Schema.Defect() }) {}

const prepare = async () => {
  const versions = releaseVersions();
  await cleanSource();
  const python = await resolveReleasePython();
  const cache = path.join(root, ".cache");
  await mkdir(cache, { recursive: true });
  const out = await mkdtemp(path.join(await realpath(cache), "release-"));

  const receipt = await Effect.runPromise(
    releaseSandbox(root).pipe(
      Effect.flatMap((sandbox) =>
        Effect.tryPromise({
          catch: (cause) => new QualificationFailed({ cause }),
          try: async () =>
            await qualifyRelease(
              liveRunner(sandbox, out, python, versions),
              versions,
              (stage) => {
                console.log(`Release ${stage}: passed`);
              }
            ),
        })
      ),
      Effect.scoped,
      Effect.provide(platform)
    )
  );

  const receiptPath = path.join(out, "receipt.json");
  await assertSource({ cleanSource, digest }, receipt.sourceSha);
  await assertTarball(
    { cleanSource, digest },
    receipt.tarball,
    receipt.tarballSha256
  );
  await Bun.write(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(
    `Verified release receipt: ${receiptPath}\nVerified tarball: ${receipt.tarball}\nSHA-256: ${receipt.tarballSha256}`
  );
};

if (import.meta.main) {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    await prepare();
  } else if (
    args.length === 2 &&
    args[0] === "--publish" &&
    args[1] !== undefined &&
    args[1] !== ""
  ) {
    const receipt = Schema.decodeSync(Schema.fromJsonString(ReceiptSchema))(
      await Bun.file(args[1]).text()
    );

    await publishVerifiedRelease(
      receipt,
      releaseVersions(),
      { cleanSource, digest },
      (tarball) => {
        const code = inheritSync(
          [
            "npm",
            "publish",
            tarball,
            "--access",
            "public",
            "--ignore-scripts",
            "--registry",
            registry,
          ],
          { cwd: root }
        );

        assert.equal(code, 0, "npm publish failed");
      }
    );
  } else {
    throw new Error(
      "Usage: bun run prepare:release [--publish <receipt.json>]"
    );
  }
}
