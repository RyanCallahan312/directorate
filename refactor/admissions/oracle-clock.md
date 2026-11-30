# Oracle clock admission

Gate: test-only change `5a970aa554d069364b1ebfd5b0bb42bdf7d4d595`, running the public entry of untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). The witness is `generateCorpus(42, 20)[2]` (zero-based), SHA-256 `da87bb0548c97f0ff793f782fdef6df5ddbc1ed064622d5c9406a023fa910f08`.

With the original harness (`1ad79c7`), two separate executions of that same baseline disagreed at step 4: the state-root lease recorded `2026-01-01T00:00:45.000Z` in one process and `2026-01-01T00:01:00.000Z` in the other. Virtual time raced the native filesystem callbacks; one trace also missed a physical beat. The gate waits for tracked native filesystem work between timer wakes. It does not drop reads, synthesize writes, or normalize UTC mtimes: these are real lease refreshes and observable evidence of the production cadence. Only explicit `advance` steps move time, including while a hold is armed.

## Focused regression

From the gate checkout or a descendant, run:

```sh
bun install --frozen-lockfile
bun run --cwd packages/opencode-directorate test:file test/blackbox/runtime.test.ts
```

One 30-second advance must record four read/write pairs at a fixture cadence of seven seconds, and the real file's mtime must be `2026-01-01T00:00:28.000Z`. Against the original harness the physical mtime assertion failed: the file still had its initial wall-clock mtime when the advance returned.

## Cross-process replay and matched negative

Run from the repository root after installing dependencies. Use separate copies of the same baseline and change only the heartbeat interval in the mutant. The checked-in comparator is pinned separately from the clock change.

```sh
pkg=packages/opencode-directorate
scratch=$(mktemp -d "${TMPDIR:-/tmp}/oracle-clock.XXXXXX")
base=e6e803f37e77c69426cb72983c4c773f323b34c8
mkdir "$scratch/base" "$scratch/q8"
for side in base q8; do
  git archive "$base" "$pkg" | tar -x -C "$scratch/$side"
  ln -s "$PWD/$pkg/node_modules" "$scratch/$side/$pkg/node_modules"
done
lease="$scratch/q8/$pkg/src/records/lease.ts"
perl -pi -e 's/HEARTBEAT_MS = 15_000/HEARTBEAT_MS = 8_000/' "$lease"
git archive 731bf2448194bcb1bd49293b477468d6aa130f4a "$pkg/test/blackbox" "$pkg/package.json" |
  tar -x -C "$scratch"
ln -s "$PWD/$pkg/node_modules" "$scratch/$pkg/node_modules"

run() {
  node --input-type=module - "$1" <<'JS'
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { generateCorpus } from "./packages/opencode-directorate/test/blackbox/corpus.ts";
import { runScript } from "./packages/opencode-directorate/test/blackbox/host.ts";
import { hashScript } from "./packages/opencode-directorate/test/blackbox/script.ts";

const corpus = generateCorpus(42, 20);
const witness = corpus[2];
assert.equal(hashScript(witness), "da87bb0548c97f0ff793f782fdef6df5ddbc1ed064622d5c9406a023fa910f08");
const split = { steps: witness.steps.flatMap(step => step.op === "advance"
  ? [{ op: "advance", ms: step.ms - 7000 }, { op: "advance", ms: 7000 }]
  : [step]) };
const held = { steps: corpus[1].steps.flatMap(step => step.op === "entered"
  ? [step, { op: "advance", ms: 20_000 }]
  : [step]) };
for (const script of [witness, split, held]) {
  console.log(JSON.stringify(await runScript(pathToFileURL(process.argv[2]), script)));
}
JS
}

for i in 1 2 3 4 5; do
  run "$scratch/base/$pkg/src/index.ts" > "$scratch/base-$i.jsonl" &
  run "$scratch/q8/$pkg/src/index.ts" > "$scratch/q8-$i.jsonl" &
done
wait

node --input-type=module - "$scratch" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const dir = process.argv[2];
const { compareTraces } = await import(pathToFileURL(`${dir}/packages/opencode-directorate/test/blackbox/compare.ts`));
const read = name => readFileSync(`${dir}/${name}.jsonl`, "utf8").trim().split("\n").map(JSON.parse);
const reference = read("base-1");
assert.equal(reference.length, 3);
for (let i = 1; i <= 5; i++) {
  const base = read(`base-${i}`);
  const mutant = read(`q8-${i}`);
  for (const [j, trace] of reference.entries()) {
    assert.equal(compareTraces(trace, base[j]), undefined);
    const diff = compareTraces(trace, mutant[j]);
    assert.equal(diff?.base?.data?.value?.modified, "2026-01-01T00:00:15.000Z");
    assert.equal(diff?.candidate?.data?.value?.modified, "2026-01-01T00:00:08.000Z");
  }
}
JS
```

For each schedule, all five baseline traces matched (four comparisons against the first process); each of the five corresponding mutant traces differed. This was measured separately for the original witness, the split advances (`53+7`, `53+7`, `113+7` seconds), and the 20-second advance between entering and releasing the admission hold. The first mutant difference in every case was a lease `fs.write` with `action: "utimes"`: baseline UTC mtime `2026-01-01T00:00:15.000Z`, mutant `2026-01-01T00:00:08.000Z`.

This was a focused gate, not full CI or a campaign. The lease-loss schedule separately exposed a duplicate host acknowledgement on resubscription; that host fix is outside `5a970aa`.
