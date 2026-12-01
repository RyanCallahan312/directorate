// Approval record only: aggregate dead-letter counts do not establish cause.
export const divergences = [
  {
    decision: "566a4fa17031ae1928effdf8659313b73a2b4a43:decision.md",
    difference:
      "That stopped-writer rejection no longer contributes one dead letter when the baseline would have counted it.",
    id: "W1a-O5",
    observable: "refactor/observable.md",
    preserves:
      "Accepted-request disposition, tells, no-event handling, request and reply identities, retry count, FIFO, claims, host writes, storage, and every other diagnostic. No new atomicity guarantee.",
    regression: {
      file: "test/mailroom-pump-disposition.test.ts",
      title:
        "a writer stopped by the ask event factory is replaced without sending it a dead letter",
    },
    scope:
      "Skip the send for an event-bearing ask-kind command (including a post) only if the writer is already non-running after its event factory returns.",
  },
] as const;
