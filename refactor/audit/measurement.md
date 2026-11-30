# Phase A baseline measurements

`refactor/baseline.json` measures the 98 tracked TypeScript modules (33,408 physical lines) under the package's `src/` at `sem-base`. It attributes sites to the owner of their source module, not the owner of the callee or an affected test. Paths in `boundaryExportCollisions` are relative to `src/`. Counts are summed across ownership units; `largest*` values are maxima. A `null` violation count or score means there is no adjudicated result, not zero or a pass.

On integration, with the detector and ledger merged and production TypeScript still unchanged from `sem-base`:

```sh
bun install --frozen-lockfile
node tools/refactor/baseline.ts
node tools/refactor/baseline.ts --check
node --test tools/refactor/baseline.test.ts
```

The generator joins `refactor/ownership.json`, `refactor/audit/mechanical.json`, and `refactor/ledger/baseline.json`. It compares both inventories to the tag, checks each detector source digest, and verifies the ledger one block at a time. It is a baseline recorder, not a candidate ratchet; after production moves, use the integration revision with the baseline source and artifacts to reproduce it.

| Gate / limit | Baseline and counting rule |
| --- | --- |
| G1 | **2,053 blocks, 3,726 comment-bearing lines** (union of parser-confirmed inclusive line coverage per file). Each detector block must match the exact source slice and exclusive UTF-16 span, then bijectively match the ledger's start line/column, inclusive end line, and body. The ledger joins adjacent `//` token bodies without inter-line indentation; 72 raw bodies differ only by that representation. The plan's 3,743 is reproduced by prefix matching `//`, `/*`, or `*`; its 17 extras are all `*execute` generator declarations and it misses no comment lines here. Auto-cleared ledger rows are still comments in this baseline. |
| G2 | 44 A3 properties outside machine literals, of which **30** are state-routing targets: four in Dispatch settlement, five in the Review observer, and 21 in the Ship actor. The other 14 denote domain targets, not machine states. This is a review of baseline A3 sites; the plan's `as const` approximation is not the counting recipe. |
| G3 | 460 syntax candidates: named access or object bindings for `context`, `getSnapshot`, `matches`, and `value`. These include ordinary objects and effects and do not cover every possible snapshot property or access form. No violation count. |
| G4 | **19 resolved direct calls** to the six `Seal.with<Group>` declarations; **0 outside the documented transition modules**. `withContainment` includes `seal/capture.ts` and `seal/coverage.ts`; `withShip` belongs to Review's `ship-link.ts`. This counts calls, not declarations, references, data mutations, or indirect/computed aliases the detector does not resolve. |
| G5 | 113 non-Seal A13 call/reference candidates, 97 with a resolved local declaration. One site may be a wrapper, a notification, or an inline commit. These are not wait edges and not violations. |
| G6 | 87 `new Map` / `new Set` sites, none lexically at module scope, and 31 with a known binding read from a nested function. This does not prove escape, retention across calls, or ownership: module/process tables can be initialized via a factory, and call-local sets can be used by nested functions. No violation count. |
| G7 | **8 `_MS` constants, 9 `Schema.Finite` fields, 6 explicitly numeric parameters**. The name filter is `now`, `until`, `deadline`, `*At`, or `*Ms` for fields and parameters; explicit unions containing `number` count, inferred and aliased parameter types do not. Bare `at` and unrelated primitive A4 findings are excluded. Storage compatibility is a separate test. |
| G8 | **24 repeated boundary export names / 50 export sites**; **10 names / 22 sites** have distinct declarations. The compiler supplies the public names and resolves aliases for primitives, slice entries, and package roots from the baseline architecture inventory. Exported types and `default` are included; only `make` and `layer` are omitted. A same-declaration re-export, such as `DirectorateRpc`, is a repeated site but not a distinct-declaration collision. A private declaration does not count. |
| G9 | Awaiting independent grading; `examScopes` identifies slice and composition packets and their source owners. The same slice is graded once even if several lanes own its modules. |
| L1 | **27 modules over 400 physical lines**; largest 2,310. Ignore the synthetic trailing empty line after final newline. |
| L2 | **78 function-like spans over 60 non-blank lines**; largest 1,317. Source formatting was checked with `oxfmt`; the detector uses each function's syntax span including non-blank comments. Nested functions count independently, and non-function machine literals contribute no separate L2 row. |
| L3 | **9 monolithic machine roots**, including the pure settlement machine, with 52 immediate inline state objects. This is not a count of independently movable regions or of nested states. |
| L4 | **24 resolved service surfaces**. Five expose more than 12 directly callable members (largest 25); eight expose more than 12 public members including non-callables (largest 31). Default-library members such as `string` prototype operations do not count. This bounds the inventory from two angles; e.g. ReviewBureau has 7 callable members and 14 public members, some of which are effect values or ports. Neither column is the adjudicated count of operations. |

## Follow-ups for the foundation guardrail and exam workers

- **G2 / G4 / G7:** Admit examples that separate domain `target` objects from machine routing (including a non-literal routing target), distinguish composed owner transitions from direct foreign `Seal.with<Group>` calls, and pin the raw-time syntax cases. Re-run on the pinned baseline before using the counts as budgets. Check whether numeric aliases are in scope for G7, separately from wire compatibility.
- **G3:** Use resolved types to identify the owner of each snapshot and the actor supplying it; count out-of-owner property/method/destructuring sites and handle generic snapshot pass-through without treating it as inspection. Admit Ship Office, Review-observer cross-family access, and safe selector/host-context examples.
- **G5:** Declare an operation-to-family table and mode; resolve wiring calls and follow completion handles across `post`, `detach`, fiber joins, and wrappers. Record per-caller illegal wait sites and separately check graph cycles. Admit both marker-clear and tap-settlement cases, plus the inline inner-door commit.
- **G6:** Review each A5 allocation for escape, lifetime, and owning table/module, including factory-returned process tables and unbound initializers. Record the table lifecycle rows required by §2.2.2 before adopting a ratchet.
- **G8 / L2 / L4:** Decide how the final check treats deliberate same-symbol re-exports and public `default` entry names. Agree how L2 handles declarative callbacks; compare candidate spans using the same non-blank recipe. For L4, classify effect-valued command/accessor members and nested capability ports as operations or data, and review definite callable overages before writing the service budgets.
- **G9:** Attach independently graded earned/possible facts per frozen slice packet (plus composition), with the grading evidence linked separately. Do not derive scores from the candidate counters.
