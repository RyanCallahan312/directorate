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

   Supply the line as the last argument if the name is repeated in the file.

2. Append `{ "id", "destination", "reason", "proof" }` to a JSON array in `refactor/ledger/resolutions/<lane>.json`. In `reason`, state what the old comment meant and where that meaning is now expressed. Use one row per ID. Auto-cleared rows do not need entries.
3. Delete the comment and run `--check` in the same change. It passes while genuinely unresolved blocks remain in source. Use `--check --complete` at the final gate to require zero unresolved rows and zero live comments.

| `destination` | Evidence `name` |
| --- | --- |
| `mode` | State key, state input, field, or named code declaration |
| `property` | Static title of the test that checks the invariant |
| `branch` | Named guard, decision member, or tagged outcome declaration |
| `duration` | Binding initialized by a direct `Duration` call |
| `value` | Named value object or typed declaration replacing the constant |
| `protocol` | ATX Markdown heading in the package's `ARCHITECTURE.md` or a staged `refactor/docs/*.md` file |
| `regression` | Static test title or ID in a `control({ id: … })` call |
| `discard` | Actual code or test that shows why the comment was redundant or false |

The proof fingerprints the destination's parsed code (including a test's body), or its Markdown section. Code fingerprints ignore whitespace between tokens and comments. The checker requires one live match, and rejects an unchanged baseline witness for a transfer. Only a reviewed `discard` can cite unchanged evidence. Re-run `--proof` when intentionally changing a destination. The checker verifies that the artifact exists and is current, not that it captures the comment's meaning; that is what the reason and audit review are for.

An open comment can move without changing its ID. If resolving only some identically worded copies, preserve distinct nearby code anchors on the copies that remain. If the anchors are indistinguishable, resolve those copies together. The check also reads untracked TypeScript under `src`, so a newly added file cannot hide a new comment.

To reproduce the inventory without overwriting it, run `bun run tools/refactor/ledger.ts --init` (JSON on stdout).
