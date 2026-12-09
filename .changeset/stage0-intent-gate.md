---
"@rc312/opencode-directorate": minor
---

Add a Stage 0 intent check before any dispatch. When a review is sealed, Directorate reads the sealed commits under a short deadline, together with the change's shape, the PR the target names, and any plan or spec paths in the request. It then formalizes the intent brief, adding inferred claims only to fill gaps and never over a stated exclusion. An Adaptive Confidence Gate lets a clear request proceed with no confirmation. It pauses Auditor, Seat, and Compliance dispatches once, only on a concrete conflict: a named commit outside the sealed range, a requested path the change does not touch, a large subsystem the stated scope never mentions, or a large change with no bar. The new `directorate_intent` tool confirms the brief, and the Directive records the pause.
