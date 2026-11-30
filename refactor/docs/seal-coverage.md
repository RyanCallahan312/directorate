## Coverage ownership

At `8fa87f23c52f98c589605b02fa6e9eb388dd3c19`, Coverage owned no service, Effect scope, finalizer, or reload state. The `markShown` map lives for one transition; its inputs are displayed page markers and the reader for that call. Chunk selection retains only its candidate prefix and line sum. Carry grouping, pairing and the caller's `keep` predicate live for one refresh or recheck transition. Only Coverage rebuilds coverage marks through the Containment group's existing `withRegions` door; capture still produces the destination geometry.

A session is an owner only when it matches the seal's owner session. The owner receipt key is literally `owner`; other readers use their session ID. A disposition can satisfy the owner's remaining obligation without creating a receipt for any reader.

## Region coordinates and stored consumers

A Region describes either an inclusive patch span or a whole-file span; the existing `patchStart === 0` sentinel distinguishes the latter. A hunk chunk stores `hunkStart` (the `@@` line), `sectionStart` (the `diff --git` line), and the old/new line numbers at `patchStart`. Metadata-only and whole-file regions need no hunk coordinates. Capture and diff still own their meanings and produce them.

An `Anchor` is the inclusive source line span on one side in a `ledger.json` entry. `FileEntry` also covers unchanged files listed by a paths target; `isChanged` excludes them, and `isDeleted` means absent from the post-image. `Changes` is a later target observation: it can carry files, a moved-base marker, or a reason those files could not be collected.

## Coverage preservation evidence

The permanent witnesses use real `Seal` and `Region` values. On `sem-base`, the mutated reads and dispositions fail their exact offset, receipt, coverage, or coercion assertions; the mutated chunk rules fail the exact selected prefix; the mutated carry rules fail the callback trace, transferred marks, or retained offsets. The pre-cutover proof ref `refs/sem-proof/w1-e-seal-coverage` (`a12c323f2c25e45f431991c4661d6e548eb23106`) contains the proposed production source and a temporary driver. It compares against the original `sem-base` production source in a separate process, over 10,000 distinct fixed inputs (seed `1818906321`). It compares ordered callback and selection traces, resulting coverage summaries, coercions, and exact native `SealJson` bytes. Each revision also decodes and re-encodes the other's output. Candidate-only mutants for nonempty keys, duplicate multiplicity, early filtering, reader obligations, disposition coercion, missing progress, and copied offsets all diverged. No temporary driver is in the branch's production tree.
