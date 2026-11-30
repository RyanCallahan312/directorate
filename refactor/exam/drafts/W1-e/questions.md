# W1-e: questions

Use only W1-e source. For a delegated capability, describe what the slice promises and identify the delegation boundary; do not infer implementation details from other slices. Three independent scoring facts per question.

1. **Admission:** For an open ToolCall, what checks run and in what order? What happens on a reported seal for each ToolCall mode? How are the other four writers admitted on a reported seal?
2. **Door stages:** What does loading do differently for a ToolCall? When can the transition and its checkpoint run or write? Who saves the final revision, and what comes back from commit?
3. **Commands and answers:** Which of the six registered seal tools use the actor door, and which only look up the seal? Who builds their returned content? What owns a posted operation and when is its outcome visible to a waiter?
4. **Session lookup and close:** What makes a session a participant? Where do `active` and `hinted` differ in fallback? Who owns marker removal, and what prevents an old close from removing a newer marker?
5. **Opening and recovery:** What does `openReview` run and publish? What is kept or discarded when the attempt fails? What observation does the port promise at commit, phase change, and filing?
6. **Capture and freshness:** In what order does worktree capture produce artifacts and check drift? What is retried? How do fixed commit, moving range, and unavailable PR head/base differ on recheck?
7. **Diff transport:** Where do file identities and patch positions come from? How many sections does a type change consume and what if counts disagree? What is measured before redaction and what bytes are saved?
8. **Sealed content:** What are the old/new source rules and the conditions for live fallback? What differs for a secret-derived new path? When does evidence try the other side versus propagate failure?
9. **Coverage:** How are selection and continuation chosen? What makes a region read or coerces a disposition? How do duplicate keys and offsets behave on capture carry?
10. **Primitive boundaries:** What path transformations happen at ingress? What does `LineRef` encode and how does marker extraction recognize a seal ID? What guarantees must `SealJson` preserve independently of these ingress transformations?
