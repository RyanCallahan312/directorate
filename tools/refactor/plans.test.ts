import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { examSliceOf, examSlices } from "./exam.ts";
import { isDestination, sourceRoot } from "./ledger-check.ts";
import type { BaselineRow } from "./ledger-check.ts";

const refactor = new URL("../../refactor/", import.meta.url);

const read = (file: string) =>
  readFileSync(new URL(file, refactor), "utf-8").trim();

const slices = examSlices.map((slice) =>
  slice.slice(slice.lastIndexOf("/") + 1)
);

const sliceOf = (file: string) => {
  const slice = examSliceOf(file);
  assert.ok(slice, `No baseline slice for ${file}`);

  return slice.slice(slice.lastIndexOf("/") + 1);
};

const checkPlans = (
  rows: readonly Pick<BaselineRow, "auto" | "id" | "path">[],
  plans: ReadonlyMap<string, unknown>
) => {
  const expected = rows.filter(({ auto }) => auto === null);
  const owner = new Map(expected.map(({ id, path }) => [id, sliceOf(path)]));
  assert.equal(owner.size, expected.length, "Duplicate baseline IDs");

  for (const [slice, plan] of plans) {
    assert.ok(Array.isArray(plan), `${slice}: expected an array of plans`);
    const seen = new Set<string>();

    for (const [index, row] of plan.entries()) {
      const at = `${slice} plan row ${index + 1}`;
      assert.ok(row && Object(row) === row, `${at}: expected a plan row`);
      assert.deepEqual(
        Object.keys(row).toSorted(),
        ["destination", "id", "proposal"],
        at
      );
      assert.equal(row.id, String(row.id), `${at}: invalid ID`);
      assert.ok(
        row.destination === String(row.destination) &&
          isDestination(row.destination),
        `${at}: invalid destination`
      );
      assert.ok(
        row.proposal === String(row.proposal) && row.proposal.trim().length > 0,
        `${at}: empty or invalid proposal`
      );

      const { id }: { id: string } = row;
      assert.ok(owner.has(id), `${at}: unknown or auto-cleared ID ${id}`);
      assert.equal(owner.get(id), slice, `${at}: wrong slice for ${id}`);
      assert.ok(!seen.has(id), `${at}: duplicate ID ${id}`);
      seen.add(id);
    }

    const ids = owner
      .entries()
      .filter(([, correct]) => correct === slice)
      .map(([id]) => id)
      .toArray();

    assert.deepEqual(
      [...seen],
      ids,
      `${slice}: missing IDs or wrong baseline order`
    );
  }

  for (const slice of owner.values()) {
    assert.ok(plans.has(slice), `Missing plan for ${slice}`);
  }
};

test("plans cover each non-auto baseline comment once, in slice order", () => {
  const files = readdirSync(new URL("ledger/plans/", refactor)).filter((file) =>
    file.endsWith(".json")
  );

  assert.deepEqual(
    files.toSorted(),
    slices.map((slice) => `${slice}.json`).toSorted()
  );

  const { rows }: { rows: BaselineRow[] } = JSON.parse(
    read("ledger/baseline.json")
  );

  checkPlans(
    rows,
    new Map(
      slices.map((slice) => [
        slice,
        JSON.parse(read(`ledger/plans/${slice}.json`)),
      ])
    )
  );
});

const plan = (id: string) => ({
  destination: "discard",
  id,
  proposal: "Redundant with code.",
});

test("plan checking handles shared roots and rejects individually missing, repeated, misplaced, or extra IDs", () => {
  const rows = [
    { auto: null, id: "one", path: `${sourceRoot}/feature/settings/file.ts` },
    { auto: null, id: "entry", path: `${sourceRoot}/platform/platform.ts` },
    { auto: null, id: "two", path: `${sourceRoot}/gui.ts` },
    { auto: "banner", id: "auto", path: `${sourceRoot}/tui.ts` },
  ] satisfies Pick<BaselineRow, "auto" | "id" | "path">[];

  const check = (settings: string[], platform = ["entry"]) =>
    checkPlans(
      rows,
      new Map([
        ["settings", settings.map(plan)],
        ["platform", platform.map(plan)],
      ])
    );

  check(["one", "two"]);
  assert.throws(() => check(["one"]), /missing IDs/u);
  assert.throws(() => check(["one", "one", "two"]), /duplicate ID/u);
  assert.throws(() => check(["one", "entry", "two"], []), /wrong slice/u);
  assert.throws(() => check(["two", "one"]), /wrong baseline order/u);
  assert.throws(
    () => check(["one", "two", "auto"]),
    /unknown or auto-cleared ID/u
  );
  assert.throws(
    () => check(["one", "two", "unknown"]),
    /unknown or auto-cleared ID/u
  );
  assert.equal(sliceOf(`${sourceRoot}/exclusions.ts`), "seal");
  assert.equal(sliceOf(`${sourceRoot}/index.ts`), "package");
  assert.equal(sliceOf(`${sourceRoot}/workflow/review/review.ts`), "review");
  assert.equal(sliceOf(`${sourceRoot}/workflow/ship/ship.ts`), "ship");
});

test("each slice retains the baseline reader and grader reports and a valid score", async (t) => {
  const scores: Record<string, { earned: number; possible: number }> =
    JSON.parse(read("exam/scores.json"));

  assert.deepEqual(Object.keys(scores).toSorted(), slices.toSorted());

  await Promise.all(
    Object.entries(scores).map(([slice, { earned, possible }]) => {
      assert.ok(
        Number.isSafeInteger(earned) && Number.isSafeInteger(possible),
        `${slice}: non-integer score`
      );
      assert.ok(
        earned >= 0 && earned <= possible && possible > 0,
        `${slice}: out-of-range score`
      );

      const passed = 10n * BigInt(earned) >= 9n * BigInt(possible);

      return t.test(
        `${slice}: ${earned}/${possible} (${passed ? "at or above" : "below"} 90%)`,
        () => {
          const exam = `exam/${slice}`;

          for (const file of ["questions", "key", "baseline-answer"]) {
            assert.ok(read(`${exam}/${file}.md`), `${slice}: empty ${file}`);
          }

          const report = read(`${exam}/baseline-score.md`);

          assert.ok(report, `${slice}: empty baseline-score`);

          const grade = report.split("\n|", 1)[0] ?? "";
          const ruling = `${exam}/rulings.md`;

          const evidence = existsSync(new URL(ruling, refactor))
            ? `${grade}\n${read(ruling)}`
            : grade;

          assert.match(
            evidence,
            new RegExp(`\\b${earned}/${possible}\\b`, "u"),
            `${slice}: score needs a grader report or recorded ruling`
          );
        }
      );
    })
  );
});
