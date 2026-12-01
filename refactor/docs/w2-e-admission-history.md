# Ship admission history

## Presence and plan lead are independent

`admissionIn` looks for the exact ID recorded in the ship's inbox. A matching history record supplies presence without classifying its message type or requiring Ship provenance. An absent inbox or missing ID is not seen. `confirmed` also reports whether the existing plan has lost its lead; it checks supersession from the plan's own origin, not from the inbox ID. A ship without a plan has no supersession reason. `inquired` consumes only presence and uses the admitted `Some(false)` fallback when a typed history read fails. None of these outcomes proves that the queued input executed.
