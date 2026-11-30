# Cold-read exam

The unit graded is a slice. When several lanes own one slice, use the union of their questions in **one** exam. The package's composition root is checked separately. Freeze the questions and their answer keys before the first implementation wave.

`seal` includes `src/exclusions.ts`; `settings` includes `src/gui.ts`, `src/tui.ts`, and `src/rpc.ts`. The package packet contains `src/index.ts`.

The frozen questions, keys, baseline answers, and independent scores for all eleven packets are at `d0f609893fbcdcc2f8e4bc697af5cda5f2e31d85`. Use `git show <commit>:refactor/exam/<slice>/questions.md` for the final exam after the temporary files have been retired. Use each slice's `key.md`, not `drafts/`, for grading. Apply the recorded Package ruling to both rounds. Nine baseline packets passed; Records earned 69/77 (70 required) and Ship earned 127/143 (129 required). Every candidate packet still needs its own 90% pass.

1. An auditor derives numbered questions and a separate answer key from behavior present at `sem-base`. Each key specifies observable facts and baseline source references. A reader must be able to answer from the slice alone. For a port, ask what the caller requires of its provider; do not ask for an implementation found only in another slice.
2. The orchestrator makes a fresh packet of just that slice's TypeScript sources at the exact revision. For the baseline, remove actual comment trivia while retaining identifiers, types, string and regex literals, and line numbers. Include no Git metadata, documentation, charts, tests, grading key, or prior responses.
3. Give the packet and the questions to a **fresh** reader. Ask for an answer with source evidence per question, including “cannot tell from this source” when appropriate. Do not give the reader the audit or the author's session. Keep the same questions and reader model/settings for the baseline and candidate.
4. A different grader sees the frozen key, questions, and anonymized answers. Score one point per stated fact; a citation or a plausible name alone earns no point. Record the facts missed, the score numerator and denominator, and any question challenged. Compare `10 × earned >= 9 × possible`, with no percentage rounding.
5. Resolve misses by changing the source and rerunning verification, or record an explicit question ruling with a reason and apply it to **both** scores. Keep the original questions, responses, and scores. Report the frozen-question commit and candidate commit with the final results.
