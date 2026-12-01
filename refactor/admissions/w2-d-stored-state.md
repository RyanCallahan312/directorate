# Ship stored-state evidence

The owned source at `c2076587f835405de1832c480649470a66b4978b` and `139377bb` is the same Git blob, `e4e57b5217359a7bdcfa87d259b6c2c32a5cccb3`. The vocabulary changes do not change the accepted wire forms or construct a second decoder. The temporary aliases point to the same functions; remove them after migrating the pinned callers.

## Retained guards

The receipt ref is `refs/sem-evidence/w2d-stored-state-verified`, pinned to `d9f1a4e1210fa51b8e84172c4415c5cdb266aa5a`. The original run used `114d3129cf2b89100f09591aefc47f8bc9de585d` (54 passing focused tests) and independently replayed the five existing guards on `sem-base` `e6e803f37e77c69426cb72983c4c773f323b34c8` (46 passing focused tests). `guards.log` and `guards-sem-base.log` name the individual assertions caught on both sources. All nine red log bytes match the commit's `SHA256SUMS` and the original scratch receipts; each shows one assertion failure, not a loader error or timeout.

| Discard row and guard | Single-site negative and actual failure | Artifact and SHA-256 |
| --- | --- | --- |
| `A1-086e6d96ae374ef9`, step spelling | Encode `fixing:` instead of `fix:`. The exact wire round trip returns the changed prefix for the same seal. | `red-step-spelling.log` · `2281c24db4b300c68969e777f76f6e6964e846840450fbf4a6a2ebf0ebc9c76e` |
| `A1-8210174ebdd7cd3c`, step key order | Prepend `step` instead of appending it. The comparison against `ship.json` rejects the changed key order. | `red-step-order.log` · `f0fcc8c5c82e3fb61ff05c470ffbc83c48b6d964d7f002811891dd8fc2f655cf` |
| `A1-79d5bfe2dd075a9c`, no-plan identity | Reconstruct a ship when there is no plan. The exact reference comparison fails despite equal fields. | `red-preserve-plan-identity.log` · `1ecc55da7ffb59d8e05ae4813fa1bc273c36e70d93e4c0c6a86739ff77d3a76c` |
| `A1-ec65d2b160a5e8d4`, consumption retention | Drop `awaiting` during consumption. The guard gets `undefined` instead of `{ ses_child: 5 }`. | `red-retain-awaited.log` · `50ee86df918ea5525ab6a8d3ebe7ca6fd837532af3bf88a4c8fd10522aab531e` |

To inspect a result, use `git show d9f1a4e1210fa51b8e84172c4415c5cdb266aa5a:<artifact>`. The same commit holds the fifth guard (unqueue must not keep the host-failure hint, `red-unqueue-host-failure.log`) and the four focused reds: allow paused to drive the loop (`aggregate-red-running.log`), activate every status on delivery (`aggregate-red-delivery.log`), canonicalize raw `-0` to `0` (`aggregate-red-zero.log`), and drop the inbox on ordinary pause (`aggregate-red-pause.log`). The earlier syntax error for the pause mutant is not counted.

## Strengthened consumption witness

The existing consumption test now compares the exact notice mapping and admitting value as well as the awaited map and host-failure hint. On both `c207658` (with only the new export names bound to the old implementations) and the candidate, the clean assertion passes. Independently adding `notices: _notices` or `admitting: _admitting` to `consumed`'s discard destructuring fails that one assertion: `undefined` in place of `{ msg_notice: "ses_child" }` or `true`. No checkout was edited for the negatives.

| Source | Clean log SHA-256 | Drop notices log SHA-256 | Drop admitting log SHA-256 |
| --- | --- | --- | --- |
| Pinned implementation | `e1138c2483977ff6163ab2be41e60d0ddba508ff3486bab47f3586a019b75d85` | `63809c5468a383c319a398f5414396feccb0d164264a1df324427c999f3f0648` | `dd77fa73c7557babfd305d04cb84f88bf76c682a0f452e081c56d2c8c75d86ff` |
| Candidate | `9d39737657582047ef01b32a65a261dc0c54f71e5be8f340d47c7c841313e695` | `30fb4113f109111229c7efa95f0c4a451835bc3ee97b6c4941e82bcba0c2e848` | `d506f2c8b0548f447e316a6cd412affbf1af86a72991a273ebbf794a47f0d867` |

## Focused checks

The 23 transition tests also passed against the pinned implementation with the export-name overlay. The candidate passed 81 focused transition, step-policy, and protocol tests and seven stored Ship contract tests. In separate assertion negatives, those transitions caught treating raw `-0` as no delivery, leaving notices through turn cleanup, matching a recheck on the wrong seal, choosing Review instead of Finish, changing attachment need on a policy stop, changing raw class field order, rewinding every round to zero, and discarding a newer child sighting.

## Ledger scope

All 59 owned original rows have native witnesses on the `dd90c505435a4ed565016f0069c9e30f4433d817` joint source. The completed-Directive witnesses follow the installed `decideReported` decision. Two existing inquiry properties keep their original row IDs and test bodies apart from the `startShip` call; their native hashes are refreshed in place. The run identity row already transferred separately to `run.ts` is not part of the 59.
