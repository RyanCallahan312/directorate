# Agents: scoring key

One point per numbered fact; **28 points** total. Evidence is from `sem-base`, relative to `packages/opencode-directorate/src/feature/agents/`.

Excluded: host-editor internals, upstream permission enforcement, Review door admission, and caller-side prefix scheduling.

1. Liaison → Auditor → Directorate Seat → Compliance. (`agent.ts:17–22`; `registration.ts:81–93,105–119`)
2. Liaison is the only role with a nonempty dispatch list. (`agent.ts:67–109`)
3. Liaison is not in the dispatchable set. (`agent.ts:28–33,132–137`)
4. Auditor, Seat, and Compliance are launchable. (`agent.ts:47–50,67–109`)
5. Only Compliance remains launchable. (`agent.ts:81–109`)
6. None. (`agent.ts:81–109`)
7. Only on an exact registered identifier, not a display name or approximation. (`agent.ts:17–26,62–64,119–137`)
8. It accepts any string, including one that does not resolve to a known role. (`agent.ts:143–153`)
9. A defined `event.agent` wins over a session lookup. (`access.ts:169–175`)
10. With no explicit name, it asks `Sessions.agent` within the hook deadline only for a covered action or a subagent call. (`access.ts:131–146,160–175`)
11. It denies rather than deferring to the host. (`access.ts:118–125,158–186`)
12. All known Directorate roles. (`access.ts:118–125,158–186`)
13. Leaves the host decision unchanged. (`access.ts:193–219`)
14. The launch is denied retryably. (`access.ts:177–211`)
15. Only when the caller resolves to a Directorate role. (`access.ts:188–211`)
16. Normal only. (`access.ts:221–230`)
17. It never changes it to allow; the hook only actively assigns deny. (`access.ts:177–231`)
18. Only tools the `ToolCatalog.harness` predicate selects. (`access.ts:34–60`)
19. Nothing; it returns before either notice or tool pruning. (`access.ts:74–91`)
20. Both keep just tools selected by `ToolCatalog.keeps` for that request agent. (`access.ts:63–110`)
21. It explains that the budget could not be confirmed in time; it does not claim that the budget is spent. (`access.ts:85–109`)
22. Ticking minutes left (and the total budget minutes in that footer); the static notice is formatted from role and phase. (`agent.ts:156–176`)
23. Only after all bundled agent assets and the bundled lens skill have been loaded and their frontmatter decoded. (`registration.ts:77–105`)
24. The error carries the affected asset path. (`registration.ts:23–37,44–73,81–101`)
25. It is left untouched. (`registration.ts:105–119`)
26. It is left untouched. (`registration.ts:120–135`)
27. Each rule object is copied rather than reusing the bundled object. (`registration.ts:111–117`)
28. The parsed `opencode/autoinvoke` metadata field. (`registration.ts:99–101,125–132`)
