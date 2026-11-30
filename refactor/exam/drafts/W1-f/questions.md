# W1-f: questions

Use only the assigned slice’s refactored source, without comments, docs, tests or history. When a neighboring service owns an operation, name the port and the outcome the slice expects; its hidden implementation is not required.

### Agents — source-only questions

1. What are the four roles, who may dispatch whom, and in which phases? How do launchable child identity, a tool caller, and a persisted ledger actor differ?
2. Walk `permission.evaluate` for a harness tool, a dispatchable child, and another subagent. Who supplies caller identity, including no name or a deadline? What happens for a confirmed seal, no seal, or unconfirmed lookup? Does the hook ever grant?
3. For outside, unlocked, locked and unconfirmed model requests, what changes in the tool list and system messages? Which answer is static and which ticks? What is merely request shaping, and who decides actual execution?
4. What does bundled registration load, validate and install, in what order? Who writes or answers on an invalid asset or existing override? What do `Host`, `Sessions`, `ToolCatalog`, `FileSystem`, and `Path` do here? Which state, if any, survives a failure/reload?

### Dispatch — source-only questions

1. Walk a fresh and a continuation `subagent.execute.before`, plus an ordinary child tool call. Who decides seat, title/prompt and resume, who writes, and what does the host receive if lookup, registration or commit is blocked or fails?
2. Map every accepted host session event to action or intentional no-op. Who provides ordering, and which write or hint follows each? When does owner custody change?
3. Explain every settlement state and how the machine gets there from persisted data. For `claim`, `enqueue`, `deliver`, `cancel`, `end`, `recover`, `resume`, and `return`, describe matching evidence, permitted result and who, if anyone, replies.
4. Walk `execute.after` when the child event was missed, the origin is absent, or the original review was reported or replaced. Who owns the origin and the binding, and who stops an unowned child?
5. Who owns a post after its waiter leaves? Who sees success, early failure, late failure or unread interruption? What is the difference between owing original evidence and marking a review to reconcile?
6. After a gap or restart, what does `settleChildren` read, what must still agree inside the door, and how does it distinguish ordinary, queued, promoted, running and orphaned work? Who commits and who answers?
7. What admits `directorate_wait`, what makes it return, who provides the committed observations and report/ledger bytes, and what does it say? Distinguish a handover, committed finish, withdrawal, phase change and report.
