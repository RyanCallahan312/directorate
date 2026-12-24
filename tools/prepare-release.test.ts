import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";

import { publishVerifiedRelease, qualifyRelease } from "./prepare-release.ts";

const sha = "a".repeat(40);
const hash = "b".repeat(64);
const tarball = path.resolve(".cache/release-fixture/directorate.tgz");

const versions = {
  bun: "1.4.5",
  dependencies: { "@opencode/plugin": "2.4.4", effect: "4.1.0" },
  openCode: "2.4.4",
  package: "0.3.0",
};

const ignoreStage = () => {};

const fakeRelease = () => {
  const calls: string[] = [];

  const state = {
    dirty: false,
    hash,
    host: versions.openCode,
    skipInstall: false,
    sha,
  };

  const reader = {
    cleanSource: () => {
      assert.equal(state.dirty, false, "Release requires a clean Git tree");

      return state.sha;
    },
    digest: (input: string) => {
      assert.equal(input, tarball);

      return state.hash;
    },
  };

  const runner = {
    ...reader,
    ci: (ref: string) => {
      assert.equal(ref, sha);
      calls.push("ci");

      return "passed" as const;
    },
    entrypoints: () => {
      calls.push("entrypoints");

      return "passed" as const;
    },
    host: () => ({
      host: state.host,
      smoke: () => {
        calls.push("real-host");

        return "passed" as const;
      },
    }),
    install: (input: string) => {
      assert.equal(input, tarball);
      calls.push("fresh-install");

      return {
        consumer: "test consumer",
        outcome: state.skipInstall ? ("skipped" as const) : ("passed" as const),
      };
    },
    pack: () => {
      calls.push("pack");

      return { artifact: "test artifact", sha256: hash, tarball };
    },
  };

  const publish = (input: string) => {
    assert.equal(input, tarball);
    calls.push("npm publish");
  };

  return { calls, publish, reader, report: ignoreStage, runner, state };
};

test("qualification runs full CI before one pack and explicitly publishes the verified path", async () => {
  const { calls, publish, reader, report, runner } = fakeRelease();
  const receipt = await qualifyRelease(runner, versions, report);
  assert.equal(receipt.tarball, tarball);
  assert.equal(receipt.tarballSha256, hash);
  assert.equal(receipt.sourceSha, sha);
  assert.deepEqual(receipt.versions, versions);
  assert.deepEqual(calls, [
    "ci",
    "pack",
    "fresh-install",
    "real-host",
    "entrypoints",
  ]);
  assert.deepEqual(
    receipt.stages.map(({ name }) => name),
    calls
  );
  assert.ok(
    receipt.stages.every(
      (stage) =>
        stage.status === "passed" &&
        stage.sourceSha === sha &&
        stage.tarballSha256 === hash
    )
  );
  await publishVerifiedRelease(receipt, versions, reader, publish);
  assert.equal(calls.at(-1), "npm publish");
});

test("a changed source SHA during CI stops qualification before pack", async () => {
  const { calls, runner, state, report } = fakeRelease();
  await assert.rejects(
    qualifyRelease(
      {
        ...runner,
        ci: (ref) => {
          const outcome = runner.ci(ref);
          state.sha = "f".repeat(40);

          return outcome;
        },
      },
      versions,
      report
    ),
    /source SHA changed/u
  );
  assert.deepEqual(calls, ["ci"]);
});

test("a dirty tree prevents CI", async () => {
  const { calls, runner, state, report } = fakeRelease();
  state.dirty = true;
  await assert.rejects(
    qualifyRelease(runner, versions, report),
    /clean Git tree/u
  );
  assert.deepEqual(calls, []);
});

test("a skipped install cannot qualify the release", async () => {
  const { calls, runner, state, report } = fakeRelease();
  state.skipInstall = true;
  await assert.rejects(
    qualifyRelease(runner, versions, report),
    /fresh-install: skipped/u
  );
  assert.deepEqual(calls, ["ci", "pack", "fresh-install"]);
});

test("a different OpenCode version cannot reach the real smoke", async () => {
  const { calls, runner, state, report } = fakeRelease();
  state.host = "2.4.5";
  await assert.rejects(
    qualifyRelease(runner, versions, report),
    /Wrong OpenCode host version/u
  );
  assert.deepEqual(calls, ["ci", "pack", "fresh-install"]);
});

test("replacing archive bytes during installation invalidates qualification", async () => {
  const { calls, runner, state, report } = fakeRelease();
  await assert.rejects(
    qualifyRelease(
      {
        ...runner,
        install: (input) => {
          const outcome = runner.install(input);
          state.hash = "f".repeat(64);

          return outcome;
        },
      },
      versions,
      report
    ),
    /tarball SHA-256 changed/u
  );
  assert.deepEqual(calls, ["ci", "pack", "fresh-install"]);
});

test("publication independently refuses dirty or changed trees, swapped bytes, incomplete stages, and a wrong host", async () => {
  const { calls, publish, reader, report, runner, state } = fakeRelease();
  const receipt = await qualifyRelease(runner, versions, report);

  const attempt = async (candidate = receipt) => {
    await publishVerifiedRelease(candidate, versions, reader, publish);
  };

  state.dirty = true;
  await assert.rejects(attempt(), /clean Git tree/u);
  state.dirty = false;

  state.sha = "f".repeat(40);
  await assert.rejects(attempt(), /source SHA changed/u);
  state.sha = sha;

  state.hash = "f".repeat(64);
  await assert.rejects(attempt(), /tarball SHA-256 changed/u);
  state.hash = hash;

  await assert.rejects(
    attempt({ ...receipt, stages: receipt.stages.slice(0, -1) }),
    /missing a required stage/u
  );
  await assert.rejects(
    attempt({ ...receipt, tarball: path.resolve("different.tgz") }),
    /Wrong artifact or source binding/u
  );
  await assert.rejects(
    attempt({ ...receipt, versions: { ...versions, openCode: "2.4.5" } }),
    /Wrong OpenCode host/u
  );
  assert.ok(!calls.includes("npm publish"));
});
