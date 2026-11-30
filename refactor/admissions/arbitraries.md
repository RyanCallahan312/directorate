# §4.2 arbitrary generator admissions

Driver: `packages/opencode-directorate/test/arbitraries.test.ts` at `e1e3fa7` (early public registry: `2fca006`). Production: untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). The positive run extracted that tag's `packages/opencode-directorate/src` with `git archive`, copied the candidate's `test/` and package manifest into the extracted package, and linked its `node_modules` to the candidate package's installed dependencies. No checkout or dependency was mutated. Node `24.11.0`, package-local Effect `4.1.0`, `@xstate/effect` `1.0.0-beta.3`, XState `6.0.0-beta.5`.

From the extracted package directory:

```sh
node --test test/arbitraries.test.ts
```

Result: **28 passed, no skips**, 2.86 s on this scratch run. `size=4`; generated cases use `directorate-arbitraries-v1:<case name>` and 1,000 completed cases per root or named property. Machine case names use `<machine>.<schema path>`; stored case names use their registry key. The six seeded falsifications below also reproduced with their recorded replay tokens, using `{ replay: token }` in place of `{ runs, seed, size }` for the matching call to `sampled`.

## Coverage and what it proves

| Check in the driver | Completed positive cases |
| --- | --: |
| `stored codec inventory classifies every JSON text boundary` | One registry comparison covering `Schema.fromJsonString` plus both plugin-storage value writes; the two external JSON readers are classified separately |
| `each stored root generates 1,000 re-decodable canonical wire values` | 10,000: Seal, Ledger, Settings, Ship state, Binding intent, attach intent, lease, pair journal, export manifest, and process Ship handover |
| `every real machine and registered logic schema decodes 1,000 generated values` | 155,000: Activation 4, Binding 17, Settlement 10, Holding 7, Observer 3, Pump 18, Review 28, Ship 57, Station 11 |
| `correlated high-filter and canonical path generators reach their real decoders` | 8,000: `ModelRef`, `SeatSpec`, `Seat`, `RepoPath`, `LineRef`, `Window`, Ship step, populated seal request |
| `reachable Review inputs and populated Binding START use correlated producer values` | 2,000: `Binding START with models`, `Review correlated start` (holding and capture per case) |
| `reachable Pump and Station events preserve their producer's identifiers` | 2,000: `Pump ask and cancel`, `Station allocated tokens` |
| `Ship handover retains hook jobs, not the raw command shape the wire rejects` | Fixed `status` command plus `Deleted` hook, real projection and codec |
| `stored epoch fields accept exact finite numbers including raw negative zero` | 12 fixed finite spellings in every tested Ship/lease field; 4 rejected Ship values and 3 rejected lease spellings |
| `real wire decoders reject malformed models, settings and reversed windows` | 2,000 across `invalid ModelRef` and `inverted seal window`; 3 fixed malformed Settings cases |

Machine sampling checks decoded shapes, not whether a random context is reachable. Discovery walks the machine, state, and registered logic metadata; the counts catch additions and omissions, and the atlas suite already covers discovery of new machine factories. The sole registered logic output declaration is Station `mark`. Absence of a declaration is not treated as an `Undefined` schema. The inventory reads the actual private declarations from isolated module copies; no duplicate schema or public production export is needed.

Stored checks run encode → real decode → canonical re-encode. The journal's two strings are actual encoded Seal and Ledger bytes; Ship uses the real storage writer shape. Generated handover is limited to the producer's hook variants; a decoded `CommandTrigger` in an arbitrary root context is not a legal handover wire value. Raw `-0` is checked before canonicalization; JSON writing emits `0` as on the baseline. No rule restricts persisted finite numbers to integral or JavaScript Date-range values. The owed-epilogue marker is an empty file, not a schema root. This driver is not the cross-revision writer/reader, ZIP, routing, or live protocol suite.

## Negative runs

For each row below, the same test driver and installed dependencies ran on the extracted baseline, with exactly one substitution materialized by a scratch Node `registerHooks` loader. The loader asserted the edit matched exactly once, then supplied the edited text for that file only. Each command was `node --import <scratch-mutant-loader.mjs> --test --test-name-pattern='<selector>' test/arbitraries.test.ts` and exited 1 on the named decoder/assertion (not a load failure, timeout, or sampling exhaustion). Edit locations are relative to the package.

| ID / selector | Single-site edit | Negative observation |
| --- | --- | --- |
| M1 · `real wire decoders` | `src/feature/dispatch/seat.ts`: replace `ModelRef`'s checked-string declaration with `Schema.String` | `invalid ModelRef`, run 1, 0 shrinks: `provider/` accepted |
| M2 · `correlated high-filter` | `test/arbitraries.ts`: in `modelRef` mapping, replace `ModelRef.make(...)` with `variant === undefined ? "no-provider" :` the original suffixed string | `ModelRef`, run 1, 3 shrinks: the real encoder rejects `no-provider` (missing `/`) |
| M3 · `real wire decoders` | `src/seal/record.ts`: remove the root `.check(windowCheck)` | `inverted seal window`, run 1, 11 shrinks: a deadline one millisecond before creation decodes |
| M4 · `stored epoch fields` | `src/workflow/ship/state.ts`: change only `ShipFieldsSchema.startedAt` from `Schema.Finite` to `Schema.Int` | Fixed corpus, case 1: real decoder rejected `-1.7976931348623157e308` at `startedAt` |
| M5 · `Ship handover retains` | `src/workflow/ship/actor.ts`: change `isHookJob(job.kind)` in `handover` to `isHookJob(job.kind) \|\| job.kind === "command"` | Fixed `status` then `Deleted`: actual handover has the extra `CommandTrigger` before the hook |
| M6 · `reachable Review inputs` | `test/arbitraries.ts`: construct the Binding actor with `SessionIdSchema.make(\`${session}-other\`)`instead of`session` | `Binding START with models`, run 1, 3 shrinks: valid but different session IDs fail equality |
| M7 · `reachable Pump and Station` | `test/arbitraries.ts`: construct pump cancellation with `RequestIdSchema.make(\`${id}-other\`)`in place of`id` | `Pump ask and cancel`, run 1, 1 shrink: valid request ID differs from the envelope |
| M8 · `every real machine` | `src/platform/station.ts`: add `INVENTORY_PROBE: Schema.Struct({})` as an event after `SUBSCRIBED` | Structural negative: Station's extra 1,000 samples run, then the inventory reports 12 roots instead of 11 |
| M9 · `stored codec inventory` | `test/arbitraries/wire.ts`: remove the `"records/lease.ts": 1` classification row | Structural negative: source discovery reports the unclassified lease codec |
| M10 · `real wire decoders` | `src/feature/settings/file.ts`: remove `.check(Schema.isMinLength(1))` from `panel.models` | After 1,000 bad-model cases pass, the fixed `{"panel":{"models":[]}}` wrongly decodes |
| M11 · `correlated high-filter` | `test/arbitraries.ts`: return `` `./${parts.join("/")}` `` directly instead of decoding the generated path | `RepoPath`, run 1, 1 shrink: decoded/re-encoded `-` instead of generated `./-`; legality alone would miss the drift |
| M12 · `every real machine` | `test/arbitraries.test.ts`: substitute `Arbitrary.Constant("not millis")` for `Arbitrary.schema(schema)` only at `station.logic.mark.output` | Accepted sample 1/1000, seed `directorate-arbitraries-v1:station.logic.mark.output`: the declared output decoder reports `Expected number \| undefined` |

Replay tokens (unescaped text, in row order where applicable):

```text
M1  [1,"directorate-arbitraries-v1:invalid ModelRef",0,0,[],"PropertyError"]
M2  [1,"directorate-arbitraries-v1:ModelRef",0,0,[0,0,0],"PropertyError"]
M3  [1,"directorate-arbitraries-v1:inverted seal window",0,0,[0,0,0,0,0,0,0,0,0,0,0],"PropertyError"]
M6  [1,"directorate-arbitraries-v1:Binding START with models",0,0,[0,0,0],"PropertyError"]
M7  [1,"directorate-arbitraries-v1:Pump ask and cancel",0,0,[0],"PropertyError"]
M11 [1,"directorate-arbitraries-v1:RepoPath",0,0,[0],"PropertyError"]
```

## Inventory follow-up: resolved declaration identities

The inventory now keeps the same 12 baseline sites by identity: ten Effect `fromJsonString` declaration owners (including the two external readers) and the `ship:*` / `ship-attach:*` plugin-storage key families. It walks the package's TypeScript project, checks that all on-disk `.ts`, `.mts`, `.cts`, and `.tsx` sources were included, and resolves callees against the installed Effect and plugin-storage declarations.

The existing `stored codec inventory classifies every JSON text boundary` test first accepts those exact live identities. One type-checked virtual project then adds the following controls:

| Fixture | Required observation |
| --- | --- |
| Comment, fixture string, and real unrelated domain methods with the same names | No new identity |
| Lease codec called through a renamed Effect import and local alias; Ship key helper renamed | Existing identities unchanged |
| `.mts` with alias-imported `fromJsonString`, `.cts` with a destructured dynamic import, and `.tsx` with aliased host `storage.set` | Three exact new identities; addition rejected until registered |
| Existing attach writer's key changes to `ship-checkpoint:*` | Registry fails even though the file still has two writers |

All 28 checks still pass with `node --test test/arbitraries.test.ts` on the candidate and with its test driver, compiler configuration and layout manifests over archived `sem-base` production source. On this machine, the live inventory alone took **2.27 s**; live plus fixtures took **4.35 s** in the candidate's **7.46 s** full focused suite.

Scope is deliberately the two installed APIs, not arbitrary persistence or dataflow. Direct named/property calls, element access, and typed callee aliases are checked. Codec identity is its file and named binding; writer identity is its file and literal/template key family, including a single-expression key helper. A recognized writer without one of those key forms fails for explicit classification. This does not follow general wrappers or reflective calls, or prove compatibility of changes within an existing wire identity; the codec and cross-revision checks cover wire behavior separately.
