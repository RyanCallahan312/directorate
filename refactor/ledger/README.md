# Comment ledger

`baseline.json` is the inventory of parsed TypeScript comment blocks at `sem-base`. It contains the original text, path, inclusive line span, start column, nearby code tokens, and stable `A1-…` ID. Do not edit it during the refactor. `--check` regenerates it from the pinned Git object and compares every row.

```sh
bun run tools/refactor/ledger.ts --inspect sample
bun run tools/refactor/ledger.ts --inspect workflow/ship
bun run tools/refactor/ledger.ts --inspect A1-69d8d45386f24087
bun run tools/refactor/ledger.ts --check
```

Review the `sample` output against the baseline source. Auto-clear is limited to standalone separators, recognized neutral headings, and exact adjacent primitive type declarations. A banner immediately followed by prose in the same line-comment block is **not** auto-cleared. The baseline has no exact restatements under this rule; the fixture covers that case. Inspect any other row and leave it open until its meaning has a destination.

Baseline sample reviewed: `A1-69d8d45386f24087` (machine), `A1-9946462d0cc9c5e0` (tool input values), `A1-bc7cc0c9f62b38b4` (desk), `A1-e97eabc3e08e486d` (door), `A1-0b64eb0e0cf0f15a` (desk), `A1-f4d1a3c7af092fb7` (host events). All six name sections; none specifies an invariant or failure policy. The remaining 2,037 non-auto rows need individual destinations.

## Resolving a row

1. Add the destination and finish formatting it. Then generate its `proof` object:

   ```sh
   bun run tools/refactor/ledger.ts --proof property packages/opencode-directorate/test/retry.test.ts "retry stops when ownership moves"
   ```

   Supply the line as the last argument if the name is repeated in the file. If the name **and** fingerprint collide across files, `--proof` includes the selected repository-relative `path`. Identical witnesses in the same file must be made distinct; line numbers are not proof.

2. Append `{ "id", "destination", "reason", "proof" }` to a JSON array in `refactor/ledger/resolutions/<lane>.json`. In `reason`, state what the old comment meant and where that meaning is now expressed. Use one row per ID. Auto-cleared rows do not need entries.
3. Delete the comment and run `--check` in the same change. It passes while genuinely unresolved blocks remain in source. Use `--check --complete` at the final gate to require zero unresolved rows and zero live comments.

| `destination` | Evidence `name` |
| --- | --- |
| `mode` | State key, state input, field, or named code declaration |
| `property` | Static title of the test that checks the invariant |
| `branch` | Named guard, decision member, or tagged outcome declaration |
| `duration` | Binding or named property initialized by an Effect `Duration` value; `.pipe(…)` and Effect `pipe(…)` support known Duration-returning steps such as `Duration.abs` and `Duration.times(2)` |
| `value` | Named value object or typed declaration replacing the constant |
| `protocol` | Nonempty ATX Markdown section, including its subheadings, in the package's `ARCHITECTURE.md` or `refactor/docs/` |
| `regression` | Static test title or static ID in a call to the package's imported `control` helper |
| `discard` | Actual code or test that shows why the comment was redundant or false |

The proof fingerprints the destination's parsed code (including a test's body), or its Markdown section. Code fingerprints ignore whitespace between tokens and comments. A `{ "digest", "name" }` proof survives a move while it still has one live match. A collision proof with `path` stays pinned to that file so it cannot silently switch to the other copy; regenerate it if the selected witness moves. Re-run `--proof` when changing the destination.

Duration and control proofs resolve the actual value imports, including aliased and namespace imports. Local lookalikes, Duration conversions and predicates, and unrecognized pipeline steps are not Duration evidence.

Test witnesses use direct `node:test` registrations with static titles and inline callbacks, including tests inside suites and awaited or returned `TestContext.test` subtests. Skipped, todo, only, or unregistered tests are not evidence. Package root tests, `test/ci/*.test.ts`, `test/controls/*.test.ts`, and `tools/oxlint/directorate/**/*.test.ts` are check or CI targets. The recursive refactor target can be run directly with `node --test 'tools/refactor/**/*.test.ts'`. For a property under `test/blackbox/`, run the existing explicit runner and record the result with the audit:

```sh
bun run --cwd packages/opencode-directorate test:file 'test/blackbox/**/*.test.ts'
```

The ledger checks that the artifact exists and is current; it does not run tests or judge their assertions. Follow the [property matrix](../properties.md) for admission evidence.

**Existing guards.** A transfer (`property`, `regression`, etc.) cannot cite an unchanged `sem-base` witness, even if it moved. If a named existing test or control already enforces the whole rule, the comment is redundant: use a reviewed `discard` and cite that exact test title or control ID. Record the invariant, the guard's exact outcome, and the run that proves it still guards the rule. For a named mutation control, run `bun run --cwd packages/opencode-directorate controls --only <id>` and confirm the clean baseline and the mutant caught by the named guard, not just the command's exit status. An existing passing test alone is not evidence that it detects the prohibited behavior. If no existing guard covers the rule, write and admit a real new check; do not edit an existing test just to change its digest.

An open comment can move without changing its ID. When resolving only some identically worded copies, the checker matches by file and nearby code anchor, then by anchor on a move, or by a remaining unambiguous original file if nearby code changed. If the checker cannot tell the retained copy from a removed one, preserve a distinguishing anchor or resolve those copies together. The check also reads untracked TypeScript under `src`, so a newly added file cannot hide a new comment.

To reproduce the inventory without overwriting it, run `bun run tools/refactor/ledger.ts --init` (JSON on stdout).
