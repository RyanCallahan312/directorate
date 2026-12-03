# Semantic refactor decisions

These decisions record why Directorate uses these conventions. The pilot evidence below applies to the pinned tree, not to later changes.

1. [Machine anatomy](machine-anatomy.md)
2. [Value objects and time](value-objects.md)
3. [Table ownership and reload](table-ownership.md)
4. [Boundary naming and the deep gate](naming-and-gates.md)
5. [Approved internal vocabulary](approved-vocabulary.md)
6. [Observable differences](observable.md)
7. [Cold-read exam results](cold-read-results.md)
8. [Acceptance](acceptance.md)

## Evidence pin

The accepted Ship pilot is `501ef8c14ca3de68b4bff0d3843d7cd585949739`, tested tree `4e80444c58ce82cb64274c8113717663353b2303`. The original run names candidate `34cc54d813286d0f3ee204825448b7b13af4d184`, which has the identical tree. Against `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), the deep run compared **2,000 equal scripts** with seed `197742019146483`, corpus SHA-256 `dea0f85eff97d0f7c170167e536810175ed4e6a6de2eaf0920ea042125606e29`, and distinct PIDs `13239`/`13240`. The passing serial gate also recorded **834/834 in each of seven stress runs**, **90 controls**, and **172 Oxlint rule and CI harness tests**. These are pilot results, not reruns on the ADR commit. To replay the deep corpus on the pinned tree, run `bun run ci:deep --seed 197742019146483`; the PIDs will differ.

See the [pilot witness and replay notes](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/docs/ship-pilot.md#verification-before-integration), [routing admission](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/routing.md), and [oracle runner admission](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/oracle-runner.md). The oracle compares host and disk traces, not snapshots or same-process overlap. The [overlap admission](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/overlap.md) and machine routing/protocol tests cover different risks.

## Historical evidence

The retired audits, admissions, and oracle sensitivity report are available in Git at `da1eacf69be7f70badfbeb05e6c3621982aa50f2`. The cold-read exam's [frozen questions, keys, and baseline scores](https://github.com/RyanCallahan312/directorate/tree/d0f609893fbcdcc2f8e4bc697af5cda5f2e31d85/refactor/exam) are available separately; the [final results](cold-read-results.md) grade the candidate against them. The [property matrix](../../packages/opencode-directorate/test/PROPERTIES.md) points to the preservation evidence.
