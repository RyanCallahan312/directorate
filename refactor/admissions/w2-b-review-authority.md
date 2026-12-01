# Review authority

This unit resolves the five original Bureau rows at lines 331, 437, 1557, 1559, and 1599. The assembled source is `a4996eba11c1c7942dbbfea0dd6a909c3be9c7ce`; the two provider files change only by comment removal. The selector receipt `A1-2a4077af4f8f7c97` is not part of this unit.

## Live witnesses

The three selected tests passed on the assembly and on untouched `sem-base` production (`e6e803f37e77c69426cb72983c4c773f323b34c8`). The old driver uses `Claims` and `Sessions` in place of `SessionHints` and `SessionMarkers`. It copies only the new port tests and the marker test with its `bureauServices` fixture. The schedules and assertions are unchanged.

```sh
node --test --test-timeout=6000 \
  --test-name-pattern 'quiescence applies the pending journal|claimed rereads session hints|close releases hints and compares markers inline' \
  packages/opencode-directorate/test/{review-actor-port,binding-markers}.test.ts
```

Each negative below changes only the named expression in `sem-base` `packages/opencode-directorate/src/workflow/review/bureau.ts`. Run the same relevant test. All five failed at the listed assertion, not at a load error or timeout.

| Property | Matched edit | Assertion reached |
| --- | --- | --- |
| Apply the actual pair before entering the caller scope | `store.settle(sealId).pipe(` → `Effect.void.pipe(` | The canonical pair is finished before entering the caller scope. |
| Close the body scope on actual caller interruption, before the next turn | `Effect.provideContext(Effect.scoped(body), caller)` → `Effect.provideContext(body, caller)` | The interrupted scope closes before the next command enters. |
| Read current bound-session hints | Remove `\|\| bound.has(sealId)` from `claimed` | The same effect observes the newly bound session. |
| Compare and remove a matching marker without a clearer | Replace `onNone: () => base.removeMarkerIf(owner, seal.id)` with `onNone: () => Effect.void` | The matching owner marker is removed without a Binding clearer. |
| Use the registered recipient after releasing hints | Replace `onSome: (clear) => clear(owner, seal.id)` with `onSome: () => base.removeMarkerIf(owner, seal.id)` | Close uses the installed receiver. |

## Carried evidence

The earlier paired run compared the actual closures at `1883ca2316b39b4eb32d0302e2d43f91afd12a2f` against the extracted providers now in the assembly. All 10,000 generated cases matched (seed `0x6a6183a2`, corpus SHA-256 `9ae737b6a5f1bde092459f08fd30fd7fb83d3bec6bcc7ec600cd59f93f8c2084`). It also checked interruption inside the scope and the exact remaining hook budget. The old pin's unrelated stale custody import required the same scratch-only alias on both sides. No alias is needed on the assembly.

In that earlier candidate, the clean guards passed and D9, Q4c, and L5 were caught at “held by another activation”, “decided at once: nothing waited”, and “the old review keeps its marker while its epilogue holds the Binding”. The current tests add the fresh-hint and pre-/post-registration schedules; they do not replace those controls. In particular, the registration witness tests routing and release order, while L5 exercises the real detached Binding receiver and serialization across two activations.
