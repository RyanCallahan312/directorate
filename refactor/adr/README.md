# Semantic refactor decisions

These are the §6.2 decisions, not a record that the later lanes have implemented them.

1. [Machine anatomy](machine-anatomy.md)
2. [Value objects and time](value-objects.md)
3. [Table ownership and reload](table-ownership.md)
4. [Boundary naming and the deep gate](naming-and-gates.md)

## Evidence pin

The accepted Ship pilot is `501ef8c14ca3de68b4bff0d3843d7cd585949739`, tested tree `4e80444c58ce82cb64274c8113717663353b2303`. The original run names candidate `34cc54d813286d0f3ee204825448b7b13af4d184`, which has the identical tree. Against `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), the deep run compared **2,000 equal scripts** with seed `197742019146483`, corpus SHA-256 `dea0f85eff97d0f7c170167e536810175ed4e6a6de2eaf0920ea042125606e29`, and distinct PIDs `13239`/`13240`. The passing serial gate also recorded **834/834 in each of seven stress runs**, **90 controls**, and **172 Oxlint rule and CI harness tests**. These are pilot results, not reruns on the ADR commit. To replay the deep corpus on the pinned tree, run `bun run ci:deep --seed 197742019146483`; the PIDs will differ.

See the [pilot witness and replay notes](../docs/ship-pilot.md#verification-before-integration), [routing admission](../admissions/routing.md), and [oracle runner admission](../admissions/oracle-runner.md). The oracle compares host and disk traces, not snapshots or same-process overlap. The [overlap admission](../admissions/overlap.md) and machine routing/protocol tests cover different risks.

## Promotion before deleting `refactor/`

Move these ADRs and the single [approved vocabulary record](../audit/approved-vocabulary.md) into `docs/adr/` and update the vocabulary link to its new sibling. Link this index from [`ARCHITECTURE.md`](../../packages/opencode-directorate/ARCHITECTURE.md) and the relevant conventions from [`src/AGENTS.md`](../../packages/opencode-directorate/src/AGENTS.md). Keep links to live declarations where still applicable; turn historical links (including retired audits, admissions, and moved pilot declarations) into `[label](https://github.com/RyanCallahan312/directorate/blob/501ef8c14ca3de68b4bff0d3843d7cd585949739/<repo-path>#<anchor>)` links, rather than retaining `refactor/` or silently retargeting historical evidence. Keep the evidence pin above with the decisions.
