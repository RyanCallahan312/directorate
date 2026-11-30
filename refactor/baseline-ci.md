# Untouched baseline

| Item | Observed |
| --- | --- |
| Local tag | `sem-base` → `e6e803f37e77c69426cb72983c4c773f323b34c8` (`main`) |
| Source inventory | 139 tracked files in `packages/opencode-directorate/src`, including 98 TypeScript modules |
| Runtime | Node 24.11.0, Bun 1.3.14 |
| Resolved at the plugin package | `effect@4.1.0`, `xstate@6.0.0-beta.5`, `@xstate/effect@1.0.0-beta.3`, `typescript@7.0.2` |
| Resolved at the repository root | `effect@4.1.2`; comparison drivers exchange data, never Effect instances, between dependency installs |
| Verification | `bun run ci`, no `SEM_LANE` switch; 39.20 seconds |

```text
14 tests: 14 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo
Oxlint rules and CI harness tests: 13.78 s (passed)
699 tests: 699 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo
Package tests (10 workers): 29.75 s (passed)
86 controls, 0 failing, baseline green, 36 s
Mutation controls: 37.72 s (passed)
ci total: 39.20 s
```

These results establish the starting suite and its mutation controls. Admission of the new oracle, new properties, and mixed-revision checks requires separate evidence.
