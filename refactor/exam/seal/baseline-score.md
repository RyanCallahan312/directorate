**Score: 105/110 (95.5%).** Five facts scored 0; all others scored 1. The supplied files specify no passing threshold, so there’s no pass/fail determination.

| Question | Score | Facts scored 0 and why |
| --- | --: | --- |
| 1. Admission | 10/10 | — |
| 2. Door stages | 8/10 | **2.7:** Says final persistence is write-only, but does not identify `Records.commit` as the delegate. **2.9:** Shows that the result contains `version`, but does not say that the version comes from the store. |
| 3. Tools and output | 10/10 | — |
| 4. Association and cleanup | 9/9 | — |
| 5. Opening and port boundaries | 7/7 | — |
| 6. Capture and freshness | 12/12 | — |
| 7. Diff transport | 11/12 | **7.10:** Omits that nonempty assembled text ends with a newline. |
| 8. Content, quote and evidence | 16/16 | — |
| 9. Selection, paging and carry | 12/14 | **9.5:** Says open seals save per-reader offsets, but leaves it implicit that continuation resumes from the saved offset. **9.6:** States the one-region requirement and one-based `from`, but omits the conversion to zero-based. |
| 10. Primitive boundaries | 10/10 | — |
| **Total** | **105/110** | **5 facts scored 0** |

Graded only against the three supplied files. No source was inspected and no files were edited.
