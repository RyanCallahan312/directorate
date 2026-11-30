# Dispatch projections and identity

## Stored run and roster

`Dispatch` is the ordered `children` field group of `seal.json`. One record shape covers launching, running, completed and failed. The decoder still accepts legacy combinations of optional fields; settlement does not tighten the decoder to the states its new transitions produce. The run's agent must be one of three dispatchable roles, while ledger `Actor` keeps its arbitrary stored name. The rendered title includes the description or role plus the exact call ID; binding compares that title to host creation evidence. A follow-up is a new run of the same child session, with separately tracked inbox message ID and explicit delivery. A model is the literal launch reference, used as panel seat identity for a Seat. Rendered users see the suffix after the provider for a Seat's model, other roles by their own name, and ledger actors by the run found for their session or their own original name when no run matches. Per-session reporting retains the latest run for each session, or each call when session is missing. Termination transitions can stamp end time; old wire fields are not discarded by decoding.

Host tool title and prompt correlation are separate. The subagent tool forwards the prompt but not the tool call ID; marked follow-up prompts include the call in that text. Mere marker presence is a cheap prefilter, before checking the exact marked text.

## Panel coverage and model references

Panel seats are computed from configured models in order and not persisted as a second status table. A completed run of one session must cover every current region to make its seat complete. Receipts do not combine across sessions. The minimum unread regions among completed sessions determines coverage when no session finishes all of them. If a completed run has incomplete coverage and its latest run is no longer outstanding the seat is partial. Otherwise the projection shows its latest run status, or not launched. A complete seat or latest outstanding run reserves the model; the first missing configured model is available for the next Seat launch. A review with no regions has no missing seats.

The launch `ModelRef` accepts `providerID/modelID#variant` as well as `providerID/modelID` without a thinking level. Settings/RPC/tool input carries model and optional variant in a plain struct so model-facing JSON Schema and wire fields stay the same. Its separate validator rejects the `#variant` suffix on `model`. `PanelSeat` projects the configuration to a launch reference by appending `#variant` only when one is present and nonempty. The default list retains the configured order and the same launch reference strings.

## Dispatch ledger obligations

The review distinguishes failed personnel from their still-open questions and entries. A failed run is suppressed when a later completed run of the same role, model, and extracted question took over. An Auditor's question can also be answered by a Liaison `answered` note; normalize an optional `question:` label but require exact remaining text. Compliance is covered only when the run has an entries line with at least one ID and every listed entry is found and no longer open; it does not matter which run decided it. Other reasons are not collapsed into a synthetic completion.

Outstanding Auditor questions and failed Auditor questions not superseded or answered become the deduplicated unanswered question projection. A question or entries line is taken from the first matching line of the prompt, falling back to its first 160 characters when neither is present.
