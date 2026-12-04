import { control, regression } from "../control.ts";

export const seal = [
  regression({
    edits: [
      {
        file: "src/seal/session-markers.ts",
        find: "    if ((yield* recordedMarker(sessionID)) !== sealId) {",
        replace: "    if ((yield* recordedMarker(sessionID)) === undefined) {",
      },
    ],
    guards: [
      {
        failure: "the new review's marker stays",
        file: "test/plugin-core/binding.test.ts",
        title:
          "abandoning files the old review without erasing the new review's marker",
      },
    ],
    id: "L5b",
    mutation:
      "a Binding's marker clear removes whatever seal the marker names, without comparing it to the closing review's",
    rule: "an old review's epilogue never erases a newer review's marker: the compare (Directive lead 5)",
  }),
  control({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: `yield* read(\`the marker of \${sessionID}\`, recordedMarker(sessionID))`,
        replace: "yield* recordedMarker(sessionID)",
      },
    ],
    guards: [
      {
        failure: "tool.execute.before returned within 10s",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "the subagent hooks return within 10 seconds when the host never answers: the launch goes as sent, and its result is left to the review's reconciliation",
      },
      {
        failure: "permission.evaluate returned within 10s",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a session outside The Directorate keeps the host's rules when the host and the disk never answer: its request is untouched, and a launch past the deadline is the host's to decide",
      },
    ],
    id: "H2",
    mutation:
      "a hook's lookup of the session's review reads the session's marker from the host with no bound",
    rule: "no Directorate hook waits on the host past its 10-second deadline: a host read on a hook path is bounded, and the hook takes its safe outcome when it is cut short (plan §2.3 step 3, R6)",
  }),
  regression({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: `return yield* lookup<HookDeadlinePassed, never>(sessionID, (waited, wait) =>
          wait.pipe(beforeHookDeadline(waited))
        );`,
        replace: `return yield* lookup<HookDeadlinePassed, HookDeadlinePassed>(
          sessionID,
          (waited, wait) => wait.pipe(beforeHookDeadline(waited)),
          records.list().pipe(beforeHookDeadline("the seal store"), Effect.as(undefined))
        );`,
      },
    ],
    guards: [
      {
        failure: "no scan of the store without the hint",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a dispatched session whose Liaison was taken over finds its review on a hook path by its hint, without a scan, even after a restart",
      },
    ],
    id: "H3",
    mutation:
      "a hook adds a deadline-bounded store scan to its fallback for a dispatched session without a usable hint",
    rule: "a hook never scans the store, even without a usable session hint",
  }),
  regression({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: `? read(\`the seal \${id}\`, records.find(id)).pipe(`,
        replace: "? records.find(id).pipe(",
      },
    ],
    guards: [
      {
        failure: "permission.evaluate returned within 10s",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
        failure: "session.context returned within 10s",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for an unlocked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q3",
    mutation:
      "a hook's lookup of the session's review loads the seal from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: a seal a hook loads is read within its deadline (acceptance audit defect 3)",
  }),
];
