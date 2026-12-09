import { test } from "bun:test";
import assert from "node:assert/strict";

import { DateTime, Schema, SchemaIssue } from "effect";

import { Gates } from "../../src/report/directive.ts";
import { SealInputSchema } from "../../src/review/binding/protocol.ts";
import { Custody } from "../../src/review/custody.ts";
import {
  ContentHashSchema,
  DeltaNode,
  FileDelta,
} from "../../src/seal/graph.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { Target, TargetKindSchema } from "../../src/seal/target.ts";

const fixture = await Bun.file(
  new URL("../stored/seal.v2.json", import.meta.url)
).text();

const lineageFixture = await Bun.file(
  new URL("../stored/seal.lineage.json", import.meta.url)
).text();

const decodeSeal = Schema.decodeUnknownSync(SealJson);
const encodeSeal = Schema.encodeSync(SealJson);

test("opening a seal pins the request and starts an empty generation, with its window and custody", () => {
  const prior = decodeSeal(fixture);

  const custody = Custody.make({
    host: prior.host,
    owner: prior.owner,
    ownerSession: prior.ownerSession,
    pid: prior.pid,
  });

  const pins = {
    baseSha: prior.baseSha,
    baseTip: prior.baseTip,
    description: prior.description,
    headSha: prior.headSha,
    id: prior.id,
    lensesOff: prior.lensesOff,
    mode: prior.mode,
    panel: prior.panel,
    postImage: prior.postImage,
    question: prior.question,
    recheckOf: prior.recheckOf,
    repo: prior.repo,
    target: prior.target,
  };

  const opened = Seal.open(pins, prior.window, custody);

  assert.deepEqual(
    { ...opened },
    {
      ...custody,
      ...pins,
      budgetMinutes: prior.budgetMinutes,
      children: [],
      createdAt: prior.createdAt,
      deadline: prior.deadline,
      deleted: [],
      files: [],
      fingerprint: "",
      gates: Gates.make({}),
      gen: 0,
      refreshes: 0,
      regions: [],
    }
  );
  assert.equal(
    Seal.open({ ...pins, postImage: "worktree" }, prior.window, custody)
      .pinsCommit,
    false
  );
  assert.equal(
    Seal.open({ ...pins, postImage: "commit" }, prior.window, custody)
      .pinsCommit,
    true
  );
});

test("Seal rebuilds without changing its source and still rejects a reversed window", () => {
  const seal = decodeSeal(fixture);
  const { window } = seal;
  const rebuilt = seal.withWindow(window);

  assert.notEqual(rebuilt, seal);
  assert.ok(rebuilt instanceof Seal);
  assert.equal(encodeSeal(rebuilt), fixture);
  assert.ok(
    Reflect.set(
      window,
      "deadline",
      DateTime.subtract(window.createdAt, { milliseconds: 1 })
    )
  );
  assert.throws(
    () => seal.withWindow(window),
    (failure) => {
      assert.ok(failure instanceof Error && SchemaIssue.isIssue(failure.cause));
      assert.match(
        SchemaIssue.makeFormatterDefault()(failure.cause),
        /deadline must not precede createdAt/u
      );

      return true;
    }
  );
  assert.equal(encodeSeal(seal), fixture);
});

test("stored Target keeps legacy optional keys distinct from the model's missing keys", () => {
  const decodeTarget = Schema.decodeUnknownSync(Target);
  const optionalTarget = Schema.decodeUnknownOption(Target);
  const encodeTarget = Schema.encodeSync(Target);
  const decodeInput = Schema.decodeUnknownSync(SealInputSchema);

  for (const kind of TargetKindSchema.literals) {
    const absent = decodeTarget({ kind });
    assert.deepEqual(encodeTarget(absent), { kind });
    assert.deepEqual(decodeInput({ target: { kind } }), { target: { kind } });

    for (const key of ["base", "commit", "head", "paths", "pr"]) {
      const input = { [key]: undefined, kind };
      const present = optionalTarget(input).valueOrUndefined;

      assert.ok(present, `stored ${key} accepts explicit undefined`);
      assert.ok(!Object.hasOwn(absent, key));
      assert.ok(Object.hasOwn(present, key));
      assert.deepEqual(encodeTarget(present), input);
      assert.throws(() => decodeInput({ target: input }));
      assert.throws(() => decodeTarget({ [key]: null, kind }));
    }

    assert.deepEqual(
      [
        absent.wholeFiles,
        absent.isCommit,
        absent.isPullRequest,
        absent.isRange,
      ],
      [kind === "paths", kind === "commit", kind === "pr", kind === "range"]
    );
  }
});

test("a seal's lineage node survives every field-group rebuild and the stored codec, and stays optional for legacy records", () => {
  const seal = decodeSeal(lineageFixture);
  const node = seal.delta;

  assert.ok(node);
  assert.equal(seal.withContainment(seal.containment).delta, node);
  assert.equal(
    seal.withContainment(seal.containment.withRegions(seal.regions)).delta,
    node
  );
  assert.equal(seal.withWindow(seal.window).delta, node);
  assert.equal(seal.withCustody({ pid: 1 }).delta, node);
  assert.equal(seal.withProtocol({}).delta, node);
  assert.equal(seal.withDispatches([]).delta, node);
  assert.deepEqual(decodeSeal(encodeSeal(seal)).delta, node);

  const { delta, ...legacy } = JSON.parse(lineageFixture);

  assert.ok(delta);
  assert.equal(decodeSeal(JSON.stringify(legacy)).delta, undefined);
});

const hash = (c: string) => ContentHashSchema.make(c.repeat(64));

test("a lineage node's file delta caches equal hashes, reads changed or new files fresh, lists files that left the change, and marks unchanged callers of a moved signature stale", () => {
  const prior = decodeSeal(lineageFixture).delta;

  assert.ok(prior);

  const parent = DeltaNode.make({
    ...prior,
    files: { ...prior.files, "src/gone.ts": hash("e") },
  });

  const node = DeltaNode.make({
    ...prior,
    exports: { ...prior.exports, "src/modified.ts": hash("f") },
    files: {
      "src/added.ts": hash("a"),
      "src/modified.ts": hash("c"),
      "src/new.ts": hash("d"),
    },
    imports: { "src/added.ts": ["src/modified.ts"] },
  });

  assert.deepEqual(
    node.deltaFrom(parent),
    FileDelta.make({
      cached: ["src/added.ts"],
      callerStale: ["src/added.ts"],
      dropped: ["src/gone.ts"],
      fresh: ["src/modified.ts", "src/new.ts"],
      signatureMoved: ["src/modified.ts"],
    })
  );
  assert.deepEqual(
    DeltaNode.make({ ...node, exports: undefined }).deltaFrom(parent)
      .signatureMoved,
    ["src/gone.ts", "src/modified.ts", "src/new.ts"],
    "a node without signatures proves no signature unchanged"
  );
});
