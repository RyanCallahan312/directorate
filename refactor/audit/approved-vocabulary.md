# Approved internal vocabulary

The user approved the following names for the semantic refactor. They are inputs to the foundation ADR and the owning lanes; this record does not mean the source has already been renamed. Paths below are relative to `packages/opencode-directorate/src/` on `sem-base`.

## Actor families, claims and routing

- `Office` becomes `KeyedActorFamily`. Retire `ReviewBureau` as its responsibilities move to `ReviewCapture`, `ReviewDoor`, `ReviewObservation`, `LaunchOrigins`, `SettingsLine`, and `ReviewReconciliation`. Keep one Review family per activation, shared by these capabilities. Keep `Mailroom`, `Pump`, `Station`, and `Desk` for their existing roles.
- Split the internal `Claims` surface (`platform/claims.ts`) by what the caller needs: `WriterClaims` for authority and `requestHandover` (formerly `yield`); `SessionHints` for seal and parent hints; `WriterCarryover` for consumable launches, handover work, and owed reconciliation; `ChangeBulletin` for announcements and subscriptions. `Granted` in Claims becomes `ClaimGranted`; the server lease's `Granted` becomes `LeaseGranted`. The names distinguish which authority a caller acquired.
- Split `Sessions` (`seal/sessions.ts`) into the write path (`ReviewDoor`), the observation stream (`ReviewObservation`), launch tracking (`LaunchOrigins`), and `SessionRouting`. Keep marker writes behind `SessionMarkers`. The routing port's `bind`, `boundTo`, `boundSeals`, and `recordedSeal` become `hintSession`, `hintedSeal`, `hintedSeals`, and `recordedMarker`. `SessionHints.hintSeal` names the underlying hint write. A hint is neither a durable custody change nor a host marker.

## Completions

| Baseline name | Approved name | Distinction |
| --- | --- | --- |
| `seal/capture.ts` `settled` | `retryCaptureOnDrift` | Retry only when files changed during capture. |
| `workflow/ship/state.ts` `settled` | `clearTurnState` | Clear data from the prior turn; keep the ship's status. |
| `post(...).settled` | `post(...).afterHandled` | Wait for the posted operation and its completion callback. |
| `mailroom.settled` | `mailroom.isQuiescent` | Synchronous observation, not a join. |
| Dispatch hook `answered` / dispatch lifecycle `answered` | `awaitPostedWrite` / `auditorQuestionAnswered` | A deadline-bounded wait versus a domain event. |
| `seal/sessions.ts` `done` | `withBudgetFooter` | Build a tool response, adding a footer only for an open review. |
| Binding `settled` / Ship desk `settled` / Records `settled` | `resetBindingChange` / `answerOnFailure` / `afterJournalApplied` | Reset transient binding data, answer a failed job, or finish a prior journal before writing. |

## Startup and recovery

| Baseline name | Approved name |
| --- | --- |
| `platform/error.ts` `recover` | `warnUnlessInterrupted` |
| Review bureau `adopt` / boot operation | `hydrateReview` / `bootOpen` |
| Ship family's boot-time `adopt` | `bootRunning` |
| Review and Ship actor `adopt` for a committed result | `applyCommitted` |
| `InnerDoor.adopt` / `adopted` | `recordCommit` / `commitResult` |
| Binding `recover` | `repairPendingIntents` |
| Review wake `recoverable` | `eligibleForOwnerWake` |

Keep `restoreLogic` for a storage reload and `reconcile` for settling from host evidence.

## Roles, admission, and status

| Baseline name | Approved names, by owner |
| --- | --- |
| `Seat` | `SeatAgent` (agent role); `PanelSeat` (configured model and variant) |
| `Gate` | `ActivationAdmission`; keep report `Gates` and `ProtocolHold` |
| `activity`, `isRunning` | `readHostSessionActivity`; `isHostSessionRunning`, `isDispatchRunning`, `isShipRunning` |
| Host outcome predicates, dispatch `isFailed` | `isHostOutcomeSucceeded`, `isHostOutcomeFailed`, `isHostOutcomeInterrupted`; `isDispatchFailed` |
| `isComplete` | `isDirectiveComplete`, `isShipComplete` |
| Custody `started`, `woken`; Ship `started`, `woken` | `initialCustody`, `recordWakeAdmitted`; `startShip`, `markShipWoken` |
| `unconfirmed` | `restrictUnconfirmedRequest` (agent access); `UNCONFIRMED_PROMPT_REASON` (Ship pause reason) |
| Ship `attached` | `appendSealToChain` (pure transition); `attachSealLogic` (effect logic) |

Keep `Seal`, `Ledger`, `Directive`, `Custody`, `Window`, `InnerDoor`, `Binding`, `Records`, `ServerLease`, `Worktree`, `ToolCatalog`, `Host`, and `ActiveSeal`. Move cross-slice consumers through the plan's expand-and-contract sequence. The internal names above do not change any published spelling: preserve tool and agent IDs, host markers and copy, stored fields and tagged values, process-table keys, and `inspect@1.settled`.
