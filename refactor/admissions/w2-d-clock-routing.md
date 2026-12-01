# Ship clock routing admission (§4.0)

The three guards added at `29472da7b4628abc663f8e98fad425e495a014aa` use a loaded clock sample of 63 and a terminal callback time of 17. A same-boot `TERMINAL` reaches `attributing` with 17; a prior-boot `TERMINAL` and ordinary `RECONCILE` reach `reconciling` with 63. Each test observes the actual entered state's input, not the event it sent.

## Before read-time extraction

`clock-routing-before.TY8Cum` is an archive of `3e9822a6ad31146c44ffefc6c5778dfa684fef6a`, tree `14d0b3fe78dcff20f2256320f8825f4663726db7`, the immediate parent of the rebased read-time commit `98c32ed`. It is **not** `sem-base`. The overlaid `test/ship-inbox.test.ts` had SHA-256 `e0fa7641ff5d278822b7af623325f1fb135e23c68b5924ce19539e1255f272cc`; its `machine/selectors.ts` adapter copy had SHA-256 `4e1539e7254f0f0ee484c0078386fd80fc276324d3580264124b070de3573f0d`. The adapter exposes held-job/submission inspection; it does not change routing or timestamp observations. All three guards passed. Each before/after mutant was a single in-memory edit to the relevant production route, not a fixture edit.

## Untouched sem-base

`clock-routing-sem-base.RZmuHx` is an archive of `e6e803f37e77c69426cb72983c4c773f323b34c8`, tree `628320b061c9ac71bf32e2bc54eae70c97af4822`. The only source overlay was `test/ship-inbox.test.ts` (SHA-256 `66c197ac16d0982dbf68a5cd20a41344e16afc069fb93d8635e903462287bcd3`): original `actor.ts`/`logic.ts`/`mailroom.ts` imports, legacy finite numbers and boot strings, and flat progress-state observation. The installed dependencies resolve through the lane's frozen install. Production `actor.ts` was byte-identical to `sem-base` before and after (SHA-256 `7bd7314bc87c3a8b46d2a9d1eabb940f29a125742c332fbfefbecfa6a660b5c1`).

| Base input expression | Mutant | Guard's observed failure |
| --- | --- | --- |
| `actor.ts:767` same-boot attribution `input: { at, ship, terminal: true }` | Use `context.now` instead of `at` | `63 !== 17` |
| `actor.ts:735` prior-boot terminal reconciliation `at: context.now` | Use that event's `at` instead | `17 !== 63` |
| `actor.ts:917` ordinary reconciliation `at: context.now` | Use the distinguishable wrong sample `17`; no terminal event is present | `17 !== 63` |

The unmodified base passed all three guards. Each single-site mutation was loaded with a Node module hook and exited 1 at its exact numeric assertion. On the candidate the same three branches retain their original timing source: live attribution uses the terminal `at` and both reconciliation branches use `readAt`, projected verbatim from `loaded.now`. No full gate was repeated.

Raw logs are `clock-routing-{before,after,sem-base}-{green,same-boot-red,prior-boot-red,ordinary-red}.log` in the lane's `.turbo/w2-d/`.
