# Ship evidence policy

## Classification is not provenance

Inbox items read metadata from the queued payload; history messages read their own metadata. A user-typed input with Ship's source is not ordinary user input, even if it carries no usable ship ID. A completion notice needs both a synthetic input and the host's subagent source with a child ID. Background work's `kind` and a model request message's `role` are separate host discriminants, not evidence that an inbox input was delivered.

History provenance is stronger than input classification: the origin needs the exact ID and this ship's stamp, an ordinary user input after it takes precedence, and a required marker must be synthetic and follow the origin. Only a different latest completed checkpoint can hide an absent origin or marker; an in-progress compaction cannot.

## What proof can establish

Without a matching input, an undelivered inbox item stays unproven, not cancelled; a known delivery with no matching input is untraceable. Matching an input requires the exact ID and a user or synthetic record. A traced result includes the input ID and the history after it only once there is a terminal record in that suffix. Checkpoint or provenance reasons come before execution failure, and the first non-success in the suffix supplies the execution reason unless the caller supplied one.

## Child holds and terminal attribution

Only `busy` waits. A running child holds regardless of whether it already has a notice. An orphaned observation alone imposes no hold. An idle child still missing its notice stays busy through 30 seconds inclusive from its recorded idle time; after that it stops as `unnoticed`. This is signed elapsed time. A missing Liaison stops as `missing`; another missing session only stops if its notice is still pending. The caller owns the separate interruption observation; `interrupted`, `missing`, and `unnoticed` each carry distinct recovery text.

A notice for a previous run of the same child cannot clear an outstanding notice or wake the ship. Both the history timestamp and a live settlement are compared inclusively to the observed running time in their respective paths. Terminal attribution uses the delivered input's time when an inbox exists, even when the time is zero. A queued input prevents an older wake from attributing a terminal outcome; wake time applies only with no inbox.

## Verification

The temporary comparison ran the real `held`, `isBusy`, and `BLOCKED` from the untouched received tree (`859581a64b5333137130b76290fdfcf55c8fc002`) and the candidate, with shared dependencies. With seed `20261130`, all 10,000 distinct schedules agreed. Each schedule compared three decoded activity observations, varying running/idle/orphaned, notice presence, and signed elapsed time on both sides of the inclusive cutoff. Changing the candidate's orphaned case to `busy` made the comparison fail.

The permanent `test/ship-evidence.test.ts` checks the public pure policy. Its baseline run used `sem-base` with only test-fixture adapters for unbranded epoch and boot values and the old host activity shape. The exact received and candidate fixtures need no adapter.

On `sem-base`, the focused tests rejected requiring a Ship ID to classify a Ship-source user input, taking an in-progress compaction as the checkpoint, falling back to a wake with an inbox still queued, and ignoring a missing Liaison. Each single edit failed its corresponding assertion.

P4's existing anchors still apply. Its named guard passed on the candidate's unmutated code and failed with the exact two P4 edits on the minimized two-turn schedule from the existing replay `[0,"20261127",13,3,[7,3,3,3,2,4,4,3,5,2,2],"PropertyError"]`. The mutation was caught at step 7 (`render`): “no automatic continuation is sent while the session executes a turn.”
