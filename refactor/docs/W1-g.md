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

## Settings dialog ports

The wizard's dialog port carries value-bearing choices (text, optional description and group, and optional disabled marker) rather than host widget IDs. Selects carry a title, optional hint and current selection. Prompts carry a title, help and optional starting text; confirmation carries the text and the two button labels. `undefined` means dismissal of a selection or prompt. Both `false` and `undefined` decline a confirmation. Alerts are acknowledged rather than used as choices. Toasts have a description and success, warning or error severity. Desktop uses the Directorate title when one is not supplied and maps warning to its default variant; the terminal leaves an omitted title to the host. Displayed paths are presentation data: terminal formats them through its host, while the settings request retains its actual file location. The bare terminal definition is type-checked against the host contract without importing its renderer at runtime.

## Settings scope and editor semantics

The main menu's names are Global Charter and Local Jurisdiction. A missing global path is shown as no global config directory. A coincident project path is disabled and explains that its `directorate.json` is the global file. Changes are local to this menu until Save. Save is a separate step, not an editor; Clear empties the draft without removing the file yet. Scope and mode editors list their literals in order with hints, include the current value, and show which value Unset would use. Dismissal keeps the draft; Unset removes the key rather than writing the fallback.

Seat edits are add, variant change, move up if not first, remove one, or clear all. The seat picker uses the enabled chat models and variants supplied by the server; a model default selection writes no `variant`. The panel enabled flag has independent On, Off and Unset selections. Budgets are per mode, use the same allowed bounds as reviews, and accept unset to remove an override. A project lens editor can remove the local override and inherit the global list, or can explicitly keep an empty list to enable all lenses. Editor dismissal and wizard dismissal operate on different draft lifetimes.

## Settings server contract

The `directorate_configure` tool is for the user, not review agents. `show` lists both scopes and the effective values, with an optional model search. `write` requires scope and settings, and `{}` removes the file. Tool decoding drops unknown input keys; file decoding instead rejects unknown keys and retains the decoding failure as the cause. A model or explicit thinking level that the host does not offer blocks the write before file replacement; the CLI helper does not invent a new variant. The summary is omitted when there is nothing to describe.

The package's `./rpc` entry exposes the same Standard Schema definition used by both hosts and the server. The read returns global and project settings, available scope paths, an effective summary and enabled chat models with thinking levels. Writes carry one scope, replacement values, and optionally the previously read settings; successful replies return the path, effective summary and whether the file was removed. The server captures its host location and services at registration. Losing RPC registration is logged without disabling reviews. An admission refusal becomes an `unavailable` settings rejection with the original explanation. Rejection reasons are `changed`, `busy` (legacy), `invalid` and `unavailable`; older servers can omit the reason entirely.

## Settings path selection

Global path precedence is `DIRECTORATE_SETTINGS`, then `OPENCODE_CONFIG_DIR/directorate.json`, then `XDG_CONFIG_HOME/opencode/directorate.json`, then `.config/opencode` under `HOME` or `USERPROFILE`. If none is available, global is absent. The project path starts at the repository root (or the command directory outside Git), then appends `.opencode/directorate.json`. A Git failure other than not being in a repository is propagated as unavailable. If global and project resolve to the same path, there is no separate project scope. When the target already exists, the replacement compares normalized previous settings only under the canonical path's process permit. The other scope has already been read to compute the effective settings shown in the reply; this is not a joint compare-and-swap.

## Ledger projections and wire shape

Ledger IDs are `F` plus a positive one-based filing number. The decoder requires the whole value; extraction from prose requires word boundaries and proceeds in text order. The dossier list has distinct seal and repository modes. With an explicit seal the tool uses session routing and reads that seal's ledger, retaining the seal header even when filters match no entries. Its brief projection is one line; the detailed projection includes the anchor, quote, and separately displayed verdicts from the active and archived generations. With no seal, the recent index shows ten in input order and can additionally show the latest reported seal even if it was not among those ten. Outside a repository it shows no seals; a different Git failure does not masquerade as an empty list.

The stored Ledger preserves entry and note order. Appending one kind of record does not rewrite the other list. A `Verdict` carries the actor, time, rationale and evidence; the confirmation severity and duplicate target are optional fields of the codec. The caller's proposed verdict has none of the server-generated metadata. A carry stores the prior entry ID and whether it was confirmed at the last report. `resolved` is for carried findings whose fix now holds, not an alternative to refutation for new entries. Note kinds remain `unanswered`, `limit`, `assumption` and `answered`.

A malformed requested entry ID is treated as a missing entry and a malformed duplicate target as a missing target, not a decoding defect. The next entry uses one plus the current entry count. The detailed list header projects the base, head (or working tree), coverage, note count and reported flag; where an entry is carried, the display identifies the earlier status, entry ID and re-check seal.

## Ordered verdict refusals

After role admission, both forms of affirmation (confirm and resolve) require session independence. Missing carry is refused before an affirmation independence check, and a verified carry is reserved to Compliance. Another session's Liaison may decide only open minor entries, must not affirm another Liaison's candidate, and cannot increase its severity. A duplicate target must exist, cannot be the entry itself, and must be open or confirmed. Liaison cannot use a lower-severity target to obscure a higher claim. These are decisions about the claim before evidence is verified, not conditions enforced by the stored status codec. A recorded verdict appends to active verdicts and clears staleness; the confirmation command alone rechecks the anchor and quote and supplies the validated pair. Continuing a carry installs the new ID while retaining the prior ID and supplied prior status as provenance.

## Directive persistence and Markdown

Only the report transitions update the seal's Protocol field group: gate memory, stale paths, freshness uncertainty, reported time, unattended marker and the assessed Directive. `directive` is absent before reporting; Ship can read the persisted assessment without parsing Markdown. The assessment contains one of complete, partial or stale and the reasons in presentation order. A freshness check can return changed paths, a failure reason, or both when the fingerprint changed and listing the paths failed. Refresh resets the gates and clears stale paths; it does not assert that freshness was verified unless verified separately.

Markdown consumes the assessed seal, dossier, reasons and status, plus optional Liaison approach and synthesis. The renderer does not verify findings. It projects confirmed entries and active severity, resolves duplicate links to roots, and counts panel credit from a seat's own entries or any of its duplicates merged into a confirmed root. Unverified leads, resolved findings, and notable refutations have their own sections. Decision detail names the actor, rationale and evidence, falling back to `?` if there was no verdict. Actor attribution uses the matching dispatch when present and otherwise the actor's agent name. The panel table shows raised, confirmed and exclusive confirmed counts. Outside Containment groups each bulk disposition by note and file with a twenty-file display cap, reports a missing Seat as a seat rather than also reporting its failed session, and includes limits and unanswered questions, not assumptions or answers. Assumptions are listed separately.

## Filing exchange and replies

The manual tool asks the review door as the owner and reports the returned Markdown verbatim. An already-reported seal returns saved Markdown without another publication. Otherwise the door supplies the seal and a lazy ledger effect; the dossier is not loaded on a saved report readback. A hold replies `ProtocolHold` alongside the next seal with updated gate memory, not a report to publish; repeated holds still check other gates. A new filing returns Markdown plus the newly reported seal. If the fingerprint was already read between gates, finalization reuses that observation. An unattended command supplies a reason and an optional abandoning owner; a mismatched owner is refused, and a deadline filing returns no report before deadline plus grace.

Review executes the publication/answer/epilogue handoff; Report chooses notice kind. Unattended filing notifies the owner with the reason and the Markdown. Liaison filing delegates a recovered notice only when the stored recovery owner matches the current owner. `noticeId` computes the same raw ID on replay, from the reported timestamp (zero if absent) and the hash of `seal.id:notice` rather than a new time or random seed. This proves stable ID, not host delivery. The epilogue attempts session closure before notice; each handled failure is logged without skipping the next named step. Cancellation can still interrupt the epilogue.

## Additional characterization and equivalence

The same archived `sem-base` replica ran each of these tests with its unchanged implementation before applying only the named mutation. All mutations below failed their named assertions, not compilation.

| Matched mutation | Witness and failure |
| --- | --- |
| `seat-nearby` | Existing panel integration test: the second Seat's add reply now mentions nearby entries. |
| `recent-only-reported` | Existing `sealIndex` test: the separately latest reported seal disappears when not in the recent list. |
| `gate-past-lock` | Existing `pushesBack` test: the locked phase incorrectly returns gap memory for a new ID. |
| `gap-past-lock-order`, `drift-past-lock-order` | Existing full gate-order fixture: each mutation independently makes a locked filing hold at that stage. |
| `compare-absent-reset` | New absent-target revoke test: the nonempty previous snapshot incorrectly turns a no-op into a conflict. |
| `keep-stale-reason` | New active-generation test: recording the verdict retains stale text instead of clearing it. |
| `forget-drift` | New A–B–A gate test: the final repeated A incorrectly holds for drift instead of moving to Dossier. |
| `drop-empty-lenses` | New normalization test: the canonical object loses the explicit empty disabled-lens override. |
| `previous-snapshot-copy` | New wizard Save test: a copy replaces the exact snapshot supplied by the selected scope. |

Logs: `sem-w1-g-admission.BfHVRn/{before,negative}-*.log` in the OpenCode temporary directory. The pre-switch proof commit `a4e4ae4` retains the old and new implementations. It compares 10,000 cases per witness:

- Seed `10_817`: verdict admission and copy, latest-edge duplicate projection, generation reopening, and revised ledger.
- Seed `31_241`: ordered dialog displays, reads, writes, and conflict versus ordinary/legacy rejection at the settings wizard.
- Seed `37_401`: exact Directive Markdown and gap-memory patches.

The fourth comparison is pinned separately at `647a58ba1f2dbe70b7599ca4541aa02b90f95577` on `sem/w1-g-normalization-proof`, with the original policy from `ceb5de0` and the replacement in the same module. From that commit and a frozen install, run `bun run --cwd packages/opencode-directorate test:file test/settings-file.test.ts`. Seed `51_621` exercises 10,000 generated configurations, optional request overrides, and empty model drafts, comparing canonical JSON bytes (not just object equality) and resolved review settings. The same file's permanent golden case explicitly requires both panel `false` and an empty disabled-lens override to survive while empty sections are omitted. The comparison driver is absent in the replacement tree.

The [per-row prose reassessment](W1-g-prose-audit.md) distinguishes cross-component agreements from policy, observable behavior and redundant wording. The notice test also corrects an audit transcription: the existing hexadecimal multiplier `0x10_00n` is decimal **4096**, not 256. Rendering and persisted IDs were not changed.

Independent comparisons address the shared-implementation and coverage limits of the original drivers:

- `8bf1909db482818c44993064ac7ef81933300310` (`sem/w1-g-wizard-proof`), `refactor/exam/wizard-proof.md`: 10,000 complete wizard traces against pristine `sem-base`, including focus after dismissal, revocation notices, and conflict rereads. Two candidate-only controls caught a lost focus and a missing toast.
- `24ae28e6c76a605d1c102c7feb601e1e23330ce6` (`sem/w1-g-dossier-proof`), `refactor/w1-g-dossier/README.md`: 10,000 Ledger comparisons and 10,000 Directive comparisons against pristine `sem-base`, with three candidate-only controls for latest duplicate edges, severity order, and locked gate admission.

These driver commits are retained locally on their proof branches; their frozen targets and exact run commands are in the cited evidence.

The follow-up ledger witnesses also passed on archived `sem-base` before their one-sided controls failed: `local-save-lock` and `spelled-save-key` isolate activation sharing and path canonicalization; `repeat-remembered-gap` and `repeat-remembered-drift` isolate hold admission; `wrong-write-error`, `hide-host-alert`, and `forget-inherited-mode` cover the typed write failure, host alert, and omitted-setting fallback. The paired `before-*` and `negative-*` logs are in the same admission directory.

The draft retains the exact schema-derived snapshot as an input to Save. Running the snapshot through a second structural schema would copy and reorder a previously read object, and could reject a host-listed seat during editing instead of returning the Save refusal. A baseline-admitted wizard test checks both. The command-local controller holds the existing settings and RPC values rather than defining a second settings codec.

These are finite fixed-seed comparisons, not a proof for every possible external Git or filesystem failure. The focused and full tests also exercise the actual registered handlers, process permit, and reply/publication seams.
