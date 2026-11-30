**Blind grade: 69/77 (89.6%).** The three frozen files specify no pass threshold, so pass/fail is undetermined.

Each score below follows the numbered facts in the key, in order.

| Question                            | Fact scores             | Subtotal |
| ----------------------------------- | ----------------------- | -------: |
| 1. State root and lease scope       | `1 1 1 1 1 1 1`         |      7/7 |
| 2. Lease file                       | `0 1 1 1 1 1 1 1 1 1`   |     9/10 |
| 3. Holding machine                  | `1 1 1 0 1 1 1 1 1 1`   |     9/10 |
| 4. Reload and loss                  | `1 0 1 1 0 1 1 1 1`     |      7/9 |
| 5. Pair journal                     | `1 1 1 1 1 1 1`         |      7/7 |
| 6. Commit, creation and filing      | `1 0 1 0 1 1`           |      4/6 |
| 7. Version, open and retention      | `1 1 0 1 1 1 1 1 1 1 1` |    10/11 |
| 8. Export interfaces and scheduling | `1 1 1 1 1 1 1 1 1`     |      9/9 |
| 9. Export payload and publication   | `1 1 1 1 1 1 1 0`       |      7/8 |

**Misses**

- **2.1:** Describes the hard link and prior write, but does not say the temporary file is a sibling of `server.lease`.
- **3.4:** “Placement failure” does not distinguish an unplaced result from an invocation error or explicitly say both end in `failed`.
- **4.2:** Identifies the shared handle rather than the actor, but does not state its full exposed interface.
- **4.5:** Gives the fence → forget → send order, but does not establish that fencing and forgetting happen synchronously.
- **6.2:** Says commit returns a store version on success, but not that it samples the version after the selected branch, including no-write.
- **6.4:** Gives the correct write order but calls the last write the “supplied seal” without identifying it as the reported seal.
- **7.3:** States the null stamp for a missing file. The discussion of other stat errors applies to retention, not version sampling.
- **9.8:** Gives the staged hard-link publication but does not identify staging as scoped.

**Borderline credits:** **4.4** treats counted references and sending `RELEASE` on the last release as equivalent to decrementing without sending on earlier releases. **5.2** treats the stated preference for a published journal as covering a failed removal that leaves it in place. **8.6** reads “returns 50” as a cap in the context of the up-to-51 lookahead.

No source was consulted and no files were changed.
