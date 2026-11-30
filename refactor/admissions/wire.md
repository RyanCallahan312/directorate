# §4.2 cross-revision stored contracts

Driver: `packages/opencode-directorate/test/contracts.test.ts` → `test/wire/suite.ts`. The permanent run pins `refs/tags/v0.2.0` (`ff2190bdf5189834d6af1d19fa6004d1a1a99117`); admission uses two independently installed copies of untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). Node 24.11.0, Bun 1.3.14, and package-local Effect 4.1.0. No tracked production file or stored fixture was changed. The runner and worker need no `refactor/` files.

## Commands

Permanent previous-release check, including the existing local fixture tests:

```sh
node --test --test-timeout=60000 packages/opencode-directorate/test/contracts.test.ts
```

For admission, the adapter lives with the test driver, while both revisions use their own production source and installed dependencies. The scratch command was `WIRE_WORKTREE="$PWD" node <scratch>/section42-admission.mjs <case>`. The following is its equivalent from the repository root, with an empty `EDIT` for the unmodified baseline. For a mutant set `FILE`, `BEFORE` and `EDIT` to the package-relative source path and exact replacement in the table below.

```sh
FILE= BEFORE= EDIT= node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withRevision } from "./tools/revision.ts";

const { FILE, BEFORE, EDIT } = process.env;
const ref = "refs/tags/sem-base";
await withRevision({ repoRoot: process.cwd(), ref, mode: "installed" }, async ({ commit, packageRoot }) => {
  assert.equal(commit, "e6e803f37e77c69426cb72983c4c773f323b34c8");
  if (EDIT) {
    const file = join(packageRoot, FILE);
    const original = readFileSync(file, "utf-8");
    assert.equal(original.split(BEFORE).length, 2, "one mutation site");
    writeFileSync(file, original.replace(BEFORE, EDIT));
  }
  const run = spawnSync(process.execPath, [
    "--test", "--test-name-pattern=§4.2", "packages/opencode-directorate/test/contracts.test.ts",
  ], {
    env: { ...process.env, DIRECTORATE_WIRE_REF: ref, DIRECTORATE_WIRE_CANDIDATE: packageRoot },
    stdio: "inherit",
    timeout: 120_000,
  });
  assert.ifError(run.error);
  assert.equal(run.signal, null);
  process.exitCode = run.status;
});
NODE
```

## Positive witnesses

- Baseline/base reruns: **6 passed, 0 failed**, 13.18 s; committed driver rerun: **6 passed, 0 failed**, 35.96 s. Previous-release run, including existing local contracts: **37 passed, 0 failed**, 12.19 s.
- Each writer receives **56 fixed cases + 224 generated cases**: 32 per stored public codec/handover with seed `wire-v1:<format>` (size 10, Ship size 24). Each reader rewrites **265** peer-produced byte strings in its own process; 12 fixed cases reject and 3 settings cases remove the file. The generators' separate 1,000-per-root admission is in [arbitraries.md](arbitraries.md).
- Each of two journal directions runs **five** schedules: before the journal rename, before each canonical-file rename, before journal removal, and a no-fault control. The other revision reads without repairing, then saves and settles. The no-fault schedule also crosses the empty `epilogue.owed` marker and Markdown report.
- Each lease direction does **14** real acquisitions as writer and **20** holder checks as reader (the actual produced file text, physical `-0` for a fresh foreign host, and five invalid epoch spellings). The fake `utimes` keeps the real mtime fresh without imposing calendar limits on the payload clock.
- Each installed revision exports a fixed review plus a sink-failure attempt. The test compares uncompressed bytes and file/directory paths, including manifest, binary snapshot, empty directory, and binary log. It ignores the outer ZIP filename, mtimes, and compression representation. The fixture paths are LF-free for `unzip -Z1`.
- The ZIP comparator accepts the intact fixture and rejects **six** counterexamples: a changed non-UTF-8 byte, an omitted empty directory, a repeated streamed name, a missing EOCD with **identical streamed entries**, a central-only renamed entry, and a central-only duplicate name.

## Single-site mutations

Every row ran the same command, seeds, and schedules as the unmodified baseline, changing just the named file in the candidate install. Each isolated run exited 1 with four passing checks and the named failing subtest (its parent also fails). Match indentation or use the shown line and its exact neighbor to isolate the substitution.

| Case | Source and exact edit | Assertion that failed |
| --- | --- | --- |
| `field` | `src/workflow/ship/state.ts`: after `  lastHostFailure: Schema.optionalKey(Schema.String),`, insert `  wireCandidateOnly: Schema.optionalKey(Schema.String),`. | `candidate-to-previous: reader changed writer's canonical bytes for ship generated 0`: the older reader silently drops the field. |
| `archive` | `src/records/archive.ts`: after `const children = yield* fs.readDirectory(source);`, insert `if (children.length === 0) return Stream.empty;`. | `ZIP entries differ`: `seal/snapshot.g2/empty/` is missing from the new export. |
| `journal` | `src/records/repository.ts`: after `const raw = committed` in `load`, replace `? committed.seal` with ``? yield* readRecord(id, file(id, "seal.json"), `Cannot read seal ${id}`)``. | `previous-to-candidate: ledger-rename: opposite reader must see the authoritative pair`: old seal, new ledger instead of both new. |
| `settings` | `src/feature/settings/file.ts`: replace `s.lenses?.disabled !== undefined` with `Boolean(s.lenses?.disabled?.length)`. | `previous-to-candidate: reader changed writer's canonical bytes for directorate.sparse.json`: explicit empty disabled list disappears. |
| `zero` | `src/workflow/ship/state.ts`: after `  const { step, ...rest } = encodeStored(state);`, insert `  if (Object.is(rest.startedAt, -0)) Object.assign(rest, { startedAt: 0 });`. | `candidate-to-previous: ship -0 raw writer lost sign of zero`: canonical JSON still matches; only the raw check catches it. |

An earlier `field` run at Ship size 10 survived: Effect's object sampler could not include optional Ship properties at that size. Size 24 reaches the new optional property, confirmed by the reverse-direction failure above. An early concurrent `archive` run also had an unrelated codec worker timeout; it is not counted. The sequential reruns above completed with the named assertions and without timeouts, import failures, or uncaught diagnostics.
