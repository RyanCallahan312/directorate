# §4.2 cross-revision stored contracts

Driver: `packages/opencode-directorate/test/contracts.test.ts` → `test/wire/suite.ts`. The permanent run pins `refs/tags/v0.2.0` (`ff2190bdf5189834d6af1d19fa6004d1a1a99117`); admission uses two independently installed copies of untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). Node 24.11.0, Bun 1.3.14, and package-local Effect 4.1.0. No tracked production file or stored fixture was changed. The runner and worker need no `refactor/` files.

## Commands

Permanent previous-release check, including the existing local fixture tests:

```sh
node --test --test-timeout=60000 packages/opencode-directorate/test/contracts.test.ts
```

For admission, both revisions use their own production source and installed dependencies. The original runs used `WIRE_WORKTREE="$PWD" node <scratch>/section42-admission.mjs <case>` with driver `56a0087`. In the split-bindings driver the equivalent explicit command is `node packages/opencode-directorate/test/wire/admission.ts <candidate-package-root> [candidate-bindings-file]`. The following materializes that candidate from the repository root, with empty `EDIT` for an unmodified baseline. For a mutant set `FILE`, `BEFORE` and `EDIT` to the package-relative source path and exact replacement below.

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
    "packages/opencode-directorate/test/wire/admission.ts", packageRoot,
  ], {
    stdio: "inherit",
    timeout: 120_000,
  });
  assert.ifError(run.error);
  assert.equal(run.signal, null);
  process.exitCode = run.status;
});
NODE
```

## Original positive witnesses (`56a0087`)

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

## Independent release and candidate bindings

Each worker is launched from its own installed package. The release gets the frozen `v0.2.0-bindings.ts.txt` as its `bindings.ts`; it does not copy or import the candidate generator or candidate test fixtures. The checkout uses its own `bindings.ts` and `test/arbitraries.ts`. `sem-base` uses the frozen bindings on the comparison side because its production sources match `v0.2.0`.

The bindings resolve the local revision's Seal, Ledger, Binding, and Handover codecs; the local SettingsStore and Ship storage reader/writers; the local Records and ServerLease layers; and the local exporter with a controlled CLI. The only shared pieces are the worker operations over the bindings, the byte/data protocol, and the assertions. Update the candidate binding or adapt its service there when an internal API changes; do not redirect the release binding to a current implementation.

To reproduce the §1.3 fixture, use the materialized `sem-base` candidate in the command above, with these candidate-only changes inside the `withRevision` callback:

1. Rename all `shipStorage` occurrences to `openShipStore` in the candidate's `src/workflow/ship/storage.ts` (one site) and `src/workflow/ship/logic.ts` (two sites). The candidate module exports `openShipStore` and **does not** export `shipStorage`.
2. Take the checkout's `test/wire/bindings.ts`, replace `export { shipStorage }` with `export { openShipStore as shipStorage }`, and write it outside the staged adapter. Pass that file as the second argument to `node packages/opencode-directorate/test/wire/admission.ts`.
3. For the wiring control, keep the production rename but omit the second argument. The candidate worker must fail linking `shipStorage`; this is a wiring control, not a preservation mutant.

Results: unmodified `sem-base`/`sem-base` **6/6** (11.79 s); the candidate-only rename with the updated binding **6/6** (12.20 s), covering both read/write directions. Retaining the unmodified candidate binding failed with `does not provide an export named 'shipStorage'`, proving the passing renamed run did not use the old implementation on the candidate side.

Ordinary collection always compares the installed `refs/tags/v0.2.0` with the checkout. It does not read `DIRECTORATE_WIRE_REF` or `DIRECTORATE_WIRE_CANDIDATE`. The permanent command passed **37/37** with both legacy variables set to nonexistent targets.
