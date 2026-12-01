# Ship decisions

## Evidence and writes

The Ship actor and its invokes collect host and review evidence. `workflow/ship/handoff.ts` interprets it without accessing the host, writing storage, or selecting a machine target. Its returned records are proposed writes; only the guarded writer makes them authoritative. `workflow/ship/state.ts` owns the stored record.

## Terminal proof

`effect/read-proof.ts` translates the history check in `evidence.ts` without turning a lack of evidence into a failure or a success. `Unproven` means the inbox input is not found **and is still undelivered**, or there is no settled turn after the input. `Untraced(reason)` means the input should be traceable but is not (e.g. the history no longer includes it). `Traced(origin, reason?)` identifies the exact input and its settled turns; an optional reason still stops the ship, including when a failed turn precedes a later success. Seeing or rendering the marker is not terminal evidence.

## Saved step inputs

`decideShip` takes the ship's original request, last step, and run counters together with the latest seal, ledger, and live target fingerprint (or the error reading them). It reads the Directive saved in that seal, never the prose of a model's response. Panel coverage is resolved before observation errors; for an otherwise readable report, drift outranks findings. An empty initial target cannot complete. An empty re-check can complete only when there is no drift or remaining work and it resolved a carried item.

## Step allowance

The actor requests one decision and observes the result of that action before requesting another. A candidate next step is refused at 30 rounds, then at six reviews since start or last resume if it would initiate a review, re-check, or finish re-check, then if it matches the last step exactly. Fixing and resuming do not start reviews. These guards do not replace a substantive pause or a conclusion; in particular a clean current report can conclude at the cap.
