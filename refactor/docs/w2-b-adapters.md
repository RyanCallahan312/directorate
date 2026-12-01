# Review adapters

## Session prefix order and cache

`sessionPrefix` registers one pipeline per kind, in `context`, `compaction`, `generate` order. It withholds the harness first and stops for agents outside the Directorate. It then resolves the hinted review once. A lookup that runs out of time restricts that request as at lockdown, with the unconfirmed-budget notice; a lookup that completes without a seal does not restrict tools and still lets the Liaison read settings. With a confirmed seal, the same instance is used to append the Liaison settings before applying lockdown.

For a resolved review, normal and drain do not change the prefix or strip tools because of phase; evacuation text is appended to tool results, not to the prefix. At lockdown the pipeline appends the notice and strips tools. The three request kinds deliberately use the same pipeline; the settings freeze belongs to the open Review, not to a hook kind or a wider cache.

## Liaison settings outcomes

When Review serves settings, use that answer even if it has no text (`Some(undefined)`); do not read defaults in that case. Without a seal or a served answer, read unfrozen settings for the seal's repository or the session's directory. A completed directory lookup without a directory falls back to the host location; an expired lookup omits the line. The disk read gets only the time left on the same hook deadline. A read error gives `unreadable: …` for that request; a timeout omits the line. None of these fallback results is frozen by the adapter.

## Seal and refresh ownership

`directorate_seal` validates the host-decoded request before calling the session's Binding, which serializes starts and chooses fresh, resume, re-check, or replacement through abandon. The adapter returns Binding's result as the tool's content. It exposes Binding's `recover` for Station boot to repair pending intents, and passes the existing `sealed` callback into Binding for the Ship handoff.

`directorate_refresh` instead parses the seal ID at the door and submits the registered tool name in an owner-only `ToolCall` to Review. Review, not Binding or the tool adapter, decides and runs the one allowed re-pin after containment drift.
