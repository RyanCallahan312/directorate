# Oracle recording host admission

Scope: the public-entry host driver at `825650f`, against untouched `sem-base` (`e6e803f`). The seven focused host tests passed. `generateCorpus(42, 40)` completed all 40 scripts with zero dead letters. This is **not** admission of the whole oracle: it does not establish 2,000 base/base comparisons or sensitivity against the original 86 controls.

## Reproduce

Run from the repository root with the package's frozen dependencies installed. The archive provides the untouched source and bundled assets; the symlink reuses the package-local Effect 4.1.0 install.

```sh
pkg=packages/opencode-directorate
scratch=$(mktemp -d "${TMPDIR:-/tmp}/sem-host-admission.XXXXXX")
git archive sem-base "$pkg" | tar -x -C "$scratch"
ln -s "$PWD/$pkg/node_modules" "$scratch/$pkg/node_modules"
base="file://$scratch/$pkg/src/index.ts"
cd "$pkg"
ORACLE_ENTRY="$base" bun run test:file test/blackbox/host.test.ts
```

The fixed replay was run in two independent Node processes, each with its own host world and activation reload:

```sh
run='import { runScript } from "./test/blackbox/host.ts";
import { filingReplayScript } from "./test/blackbox/corpus.ts";
console.log(JSON.stringify(await runScript(new URL(process.argv[1]), filingReplayScript)));'
node --input-type=module -e "$run" "$base" > "$scratch/fixed-a.json"
node --input-type=module -e "$run" "$base" > "$scratch/fixed-b.json"
node --input-type=module -e '
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const filing = { at: "2026-01-01T00:00:00.000Z", seal: "directorate-20260101000000-c0c0c0" };
const id = "msg_b76daa800001pbHBJnQZD8kspC";
for (const file of process.argv.slice(1)) {
  const trace = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(trace.filingReplay, filing);
  assert.deepEqual(trace.events.flatMap(e => e.filing ? [e.filing] : []),
    ["attempt", "admitted", "attempt"].map(phase => ({ ...filing, id, phase })));
  assert.ok(!trace.freshIds.some(fresh => fresh.value === id));
}' "$scratch/fixed-a.json" "$scratch/fixed-b.json"
```

The corpus command used the same `base` URL:

```sh
ORACLE_ENTRY="$base" node --input-type=module -e '
import assert from "node:assert/strict";
import { runScript } from "./test/blackbox/host.ts";
import { generateCorpus } from "./test/blackbox/corpus.ts";
const entry = new URL(process.env.ORACLE_ENTRY);
let count = 0;
for (const script of generateCorpus(42, 40)) {
  assert.equal((await runScript(entry, script)).deadLetters, 0);
  count += 1;
}
assert.equal(count, 40);
'
```

## Matched negatives

Copy the archived package to a separate scratch tree for each row (preserving its `node_modules` symlink). Apply the edit exactly once. From the live package directory, run `ORACLE_ENTRY=<mutant-file-URL> bun run test:file --test-name-pattern='<title prefix>' test/blackbox/host.test.ts`. Each command completed one test and exited `1` at the assertion below, not at import or timeout.

| Title prefix | Single edit under `packages/opencode-directorate/src` | Assertion that failed |
| --- | --- | --- |
| `public filing reload` | `feature/report/filing.ts`: replace `noticeId(seal, "unattended").pipe(` with `Effect.sync(() => SessionMessage.ID.create()).pipe(`. | `a replay must reuse the exact raw filing ID`, after both pre-dedupe attempts were observed. |
| `public Ship sends` | `workflow/ship/logic.ts`: replace `const intended = yield* Effect.exit(persist(intent));` with `const intended = yield* Effect.exit(Effect.void);`. | `manual prompt must see its exact intent before admission`, after reaching the real prompt callback. |
| `public unattended filing` | `records/repository.ts`: swap the adjacent `Effect.andThen(writeText(file(s.id, EPILOGUE_OWED), "")),` and `Effect.andThen(writeText(file(s.id, "report.md"), md)),` lines in `publish`. | `owed.order < report.order && report.order < sealWrite.order && sealWrite.order < notice.order && notice.order < removed.order`. |
| `public export records` | `records/export.ts`: replace `yield* fs.link(temp, archive);` with `yield* Effect.void;`. | `link && reply && link.order < reply.order`: the successful reply had no published ZIP. |

## Runtime inputs to register

- `test/blackbox/host.test.ts` normally resolves the package's `.` export, `src/index.ts`. `ORACLE_ENTRY` is a local-only test override; normal CI rejects it. The two-process runner instead launches `test/blackbox/oracle-child.ts` via `tools/oracle-run.ts`, passing the revision's public entry as an explicit file URL.
- Entry activation reads `agents/directorate_{auditor,compliance,liaison,seat}.md` and `skills/directorate-lenses/SKILL.md` relative to `src/feature/agents/registration.ts` in the **selected revision**. It does not read the linked skill references during activation.
- The host reads **no** `test/stored/*` files. It builds `repo/src/{a,b}.ts` and `state/<seal>/{seal.json,report.md}` in the script's private world. Settings resolve to `home/settings.json` and `repo/.opencode/directorate.json`; leases, snapshots, and exports are also private-world paths. The export transcript/log fixture is inline in `test/blackbox/process.ts`.
