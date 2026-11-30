# §6.6 malformed Ship host epochs

The installed `@opencode/schema` 2.4.2 event envelope's `created` is `Schema.Finite`: decoding the full envelope would reject these inputs. Directorate's Effect plugin tap does not re-decode that envelope. Host subscription provides bus events by type, Station's routing decodes only the fields it needs, and Dispatch's `isSessionEvent` checks the type alone. The test bus deliberately supplies a malformed `created` directly through that interface, after any upstream normalizer. It is not a claim that ordinary OpenCode publishing manufactures nonfinite timestamps.

Both paths run through the live Station → Ship Office → Mailroom → Ship machine. Execution failure becomes `TERMINAL`; inbox delivery becomes `SETTLED`. The baseline observation differs from the suspected `EventRejectedError`/`ShipEventUnheard` path: on the installed actor setup, the trigger constructor rejects the timestamp during the transition, the Ship writer stops, and its claim goes back. The tap takes the next event, a valid inbox delivery, and a successor activates the Ship. The Review share independently logs its existing `Invalid date` warning for each malformed event. There is no additional Ship warning on the baseline.

The regression at `a248407bb386266e7cae5eee01ee03370687e4dc` raised a constructor defect in the Office instead. Station caught it, logged a Ship warning and marked the share missed, but both writers stayed live. Using the encoded side of `EpochMillis` for the two incoming machine events lets the original delivery path run before checked construction of the queued trigger. It leaves Handover and stored `EpochMillis` unchanged. The original direct receipt/finalizer, stop and claim cleanup still own their work.

## Evidence

```sh
bun run --cwd packages/opencode-directorate test:file \
  --test-name-pattern '^malformed host epochs' test/tap-shares.test.ts
```

The identical test registration and existing `settleOnClock` helper import were overlaid on two independent source archives, `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and `a248407`, both using the frozen-installed packages. No production file was overlaid. The two malformed inputs are `NaN` for inbox delivery and `Infinity` for execution failure, with a valid delivery between them. Both old and repaired runs passed **1/1**. The unrepaired kernel failed the actual claim assertion (`the rejected inbox and execution events each retire their writer`, held state `[true, true]` instead of `[false, false]`), not a timeout or a load error. Archives, witness and logs are retained in OpenCode scratch `kernel-edge.xA5mmd`.

Adjacent constructors were checked at their sources: the idle hook, Ship start/load and lease placement sample Effect's live clock; the reconciliation reader projects an already-decoded host `DateTime.Utc`, not a bare `HostEvent.created`. The installed host DateTime codec checks finite input before constructing a calendar instant. Boot and activation brands add no constraint to their generated strings; Claims already validated the epoch as a string when reading it back out of a raw slot. Write numbers start at zero and add one only after writes, so this counter cannot reach a nonfinite value. No adjacent real host path needed another change.
