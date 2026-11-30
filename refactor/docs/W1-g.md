# Settings, Dossier and Directive

## Characterization admissions

The three lane-owned test files were copied onto a `git archive sem-base` expansion and run with its frozen install. Thirteen tests passed. The four new assertions were also run separately against these one-sided changes to that copy; each failed with an assertion, and the source was restored between runs.

| Assertion | Mutated branch |
| --- | --- |
| Resolving a root reopens all latest-edge descendants | Use the latest direct edge instead of traversing to the root. The transitive descendant is stranded. |
| Resolution of a new self-raised entry refuses missing carry first | Skip the missing-carry rule for the raising session. The response instead cites session independence. |
| Drift remembers the last held fingerprint and precedes the Dossier | Skip drift when the Dossier can hold. The response instead names Unverified Dossier. |
| Normalization retains explicit panel-off and lens-clear overrides | Treat the panel enable flag as a truthy value instead of testing for presence. Canonical bytes lose the `panel` section. |

Local command output: `sem-w1-g-admission.BfHVRn/{baseline,negative-*}.log` under the OpenCode temporary directory.

## Charter, jurisdiction and request

`directorate.json` under the OpenCode global config directory supplies global defaults; `<repo>/.opencode/directorate.json` supplies project overrides inside each section, not whole-section replacements. An explicit empty disabled-lens list cancels inherited disabling; an explicit `panel.enabled: false` cancels inherited enablement. An empty draft model list is not a stored override. Mode and minutes named in a seal request take priority, and a nonempty requested model list wins even with `panel: false`. This payload does not include the host's Location or the reason for an RPC rejection.

## Command-local settings state

| Value | Owner and lifetime | Release |
| --- | --- | --- |
| Dialogs, RPC client, request location, optional abort signal | Host callback; selected at invocation (current session for Desktop, current or default location for terminal) | Callback ends; Desktop unload interrupts its command and does not show an interruption alert. |
| Scope, last read, inherited defaults, normalized draft, main-menu focus | One wizard invocation; neither stored nor transferred to another invocation | Discard or successful Save closes the invocation. Conflict reload replaces the read and draft but does not choose a new scope. Ordinary refusal keeps the existing draft. |
| Seat list and focus, budget draft and mode focus, lens set and focus | The relevant editor invocation | Returning to the main menu projects edits to its draft and drops editor focus. The lens set is rebuilt from effective settings per selection, not retained globally. |
| Version to compare | Selected scope from the last successful wizard read; the direct tool does not supply it | Replace it only after reread, not when an editor modifies the draft. |
| Pending replacement permit | The platform process lock, keyed by the real target parent and filename; not a UI lock | Platform finalizer releases on success, failure or interruption. Peer-scope read happens separately before taking the target permit. |

## Host and RPC surface

The Desktop command adapts dialog choices by removing disabled options and translates warning toasts to the Desktop default variant. The terminal keeps disabled options, maps groups to categories, shortens displayed paths, and registers the slash command in the global key layer so it is available at the prompt. Both use `DirectorateRpc` from the package RPC entry. The command adapter converts host promise rejection to a settings error; a legacy RPC rejection with no reason remains an ordinary refusal, not a conflict. The server checks admission before either RPC touches settings, and validates models and requested thinking levels before any guarded replacement. A previously nonempty draft revoked after another activation deletes the file is the absent-target no-op, not a compare failure.

## Dossier authorization and writes

The Ledger is the immutable `ledger.json` contract, distinct from its tool rendering. Add, verdict and note each submit a revision through the review door; only successful revisions are committed. A verdict claim is adjudicated before checking evidence references. Confirmation alone revalidates its anchor and quote against the sealed code. The status is not itself authority: even an open entry can be outside Liaison jurisdiction, and the raising session can withdraw only while open, not confirm or resolve. An answered note identifies the exact failed Auditor question after question-text normalization and can only come from the Liaison. A Seat's add reply never includes nearby IDs or titles; the restriction is not a statement about every Ledger operation. Lens identifiers have corresponding playbooks in the Directorate lenses skill.

## Verification generations

The active verdicts, not history, determine the latest confirmation severity and duplicate link. A duplicate can end at a confirmed or unconfirmed root, or have no root because of a missing link or cycle. Only a confirmed root clears a duplicate. When a root is refuted or resolved, classify every dependent against the same post-verdict graph before reopening any link. Reopening archives the generation's active verdicts in order and carries its last effective severity into the new generation. Re-check carry provenance records the prior entry ID and status separately from the new generation's current state.

## Filing and publication

Manual filing checks Coverage, Seats and Active Personnel before asking for a current fingerprint, then Containment Drift before Unverified Dossier. Holding a gate revises memory but does not publish. Gap keys accumulate remembered IDs; drift replaces one fingerprint and can therefore hold on `A → B → A`. Lock bypasses all holds, and refresh clears gate memory. The status assessment is independent: changed code is stale even if gaps also make the review incomplete, lock alone is advisory, and an unattended otherwise-complete report is partial. Only confirmed entries become verified findings; current evidence and archived generation history are not interchangeable.

Records publishes the owed marker, report Markdown, and reported seal in that order. The epilogue reads the published report, attempts to close the review's sessions, then sends the applicable notice. If interrupted before clearing the owed marker, boot can replay from the persisted filing. The derived notice ID uses the stored report time and the hash of the seal ID and notice kind; it is not allocated from the current time. Handled failures can still clear the marker: this is a replay rule, not an exactly-once delivery guarantee.
