# Ship command and storage proof

Receiver: `26a513d82ef7e784342a9df4745ad48d334a39f4`. Preservation base: `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). Node 24.11.0, Bun 1.3.14, Effect 4.1.0. Read `${TMPDIR%/}/opencode/sem-w2e-command-storage.path` for the evidence directory (`$out`); its `work/` is the owned worktree.

## §4.0: command and read contracts

`node --test --test-timeout=8000 packages/opencode-directorate/test/ship-command.test.ts "$out/storage-reads.mjs"` passed ten checks with `SHIP_TEST_ROOT` set to the untouched `sem-base` production checkout and the candidate focused command test copied over. The candidate production checkout passed the same ten checks.

For each negative, run the same file with `SHIP_MUTANT=<id>` and `node --import "$out/mutants.mjs" --test --test-timeout=8000`. Each hook made one substitution in one `sem-base` module and each run exited 1 on a test assertion. The original fixed examples, not a new generator, feed these checks.

| Check | Mutant | Failing observation |
| --- | --- | --- |
| Exact verb and case/space boundary | `verbs`: stop normalizing before `verbOf` | `  STATUS\n` no longer parses to Status; uppercase Forget also fails |
| Exactly one case-preserving forget ID | `forget`: lowercase the captured ID | `msg_AbC` changes to `msg_abc` |
| Leading recheck vs. a request | `recheck`: exclude inputs containing `=` | `--recheck=directorate-a` returns Start |
| Preserve the full Start body | `start`: store trimmed request | the surrounding spaces of `status of the parser` are lost |
| Attachment and clear policies | `attachment`: swap Forget for Resume; `clear`: remove Forget | Resume starts refusing attachments; Forget ceases to clear |
| Directorate agent refusal | `agent`: replace the refusal message | the exact `ShipElsewhere` message assertion fails |
| Status projection | `status`: remove request trimming in display | a whitespace-only request no longer displays `(configured defaults)` |
| Location-scoped strict read | `owner`: mark all decoded ships owned; `load`: swallow malformed input | a second workspace in the same directory becomes owned; corrupt data no longer fails |
| Optional reads | `peek`: return raw failed decode; `intent`: project seal without decoding | malformed state and malformed seal are returned rather than absent |
| Scan | `scan`: accept any key suffix; `cursor`: ignore the supplied cursor | malformed key appears on the page; the second page returns the first cursor |

`refusal-contract.mjs` checks the live union has exactly the three command classes, decodes to those same constructors, rejects a storage failure, and is re-exported by identity. It also checks the exact reader operation set. Candidate-only invalid fixtures `duplicate-refusal` (same members in a second union) and `raw-removal-port` (expose host `remove`) failed the identity and read-port assertions respectively. The old base located the union on `logic.ts` and exposed raw storage methods; those are not positive structural fixtures.

## §4.5: parser dispatch equivalence

`node "$out/parser-contrast.mjs" "$out/base" "$out/work"` ran the actual exported parser in each production graph. It compared the encoded tagged result, attachment policy and clear policy for 10,000 distinct deterministic inputs; no seed or shrink replay is needed. Coverage: Status 1,000, Pause 1,000, Resume 1,000, Stop 1,000, Forget 2,000, Recheck 1,000, Start 3,000. Nine fixed edges add, among others, empty and whitespace-only input, bare Forget, bare recheck and zero-width characters. Generated inputs vary whitespace/case, including Unicode space and LF; mix a one-token ID with multi-token Forget; and distinguish colon, equals and newline after recheck. This is a real parser comparison, not an Office/actor or host-execution schedule. The caller routing, `describe`, and refusal constructors/messages are not rewritten.

## Guarded writer and wire

The candidate's `storage.ts` changes only comments. `e340b60` remains the physical-writer receipt; preserve both minted write sites, permit ownership and finalizers. The retained `writer-move-focused.log` from `sem-w2-e-receipts` records KRENDER (`only the physical render counts`), D10 (`the held render still owns the record`), F5 (`closing returned at its 30-second cap, not before or after`), the separate 20-second N11 admission guard, and the ten Ship protocol/Set-identity checks. On `sem-base`, `packages/opencode-directorate/test/controls/RESULTS.md` records D10 caught at `the deleted ship stays deleted`, F5 and W4 caught at the exact close cap, and A7/A7b caught at the interruptible stamp and subsequent link assertions. The baseline F5 mutation independently catches early closure in [protocol admissions](protocol.md#matching-negative-runs); [overlap](overlap.md) holds the actual claim across close. The corrected Set tracker receipt `outstanding-writes-contrast-final.log` records 10,000 schedules; `outstanding-writes-bucket-negative.log` records the identity-check mutation returning `true` instead of `false` for the replacement bucket. No tracker code was edited here.

`076d7e6` records the actual guarded writer (normal, attach, and reverse readback) with installed `sem-base` and `v0.2.0` pins. `266bbc9` records the existing empty and LF-plus-colon recheck-fingerprint cases, strict canonical byte assertions and their matched reject-empty and reject-LF decoder negatives. These are stored recheck steps, not command `--recheck` requests. The exact fixture patch is delivered separately: `git show 266bbc9:wire-cases.patch`. There is no second wire fixture or test added here.

These receipts do not prove every worker timing, arbitrary parser string, or host delivery. A persisted render bit is not proof that OpenCode received the replacement; a write timeout is not proof of cancellation.

## Owned scope

`command.ts` falls from 209 to 170 physical lines and from 149 to 135 nonblank code lines. `storage.ts` falls from 273 to 232 physical lines and retains the same 195 nonblank code lines with the same content. Both have zero parsed comment tokens. `makeWriter` still has 98 nonblank lines (limit 60): reducing the inherited closure would be a separate writer change. No exported symbol or consumer moved in this subunit.
