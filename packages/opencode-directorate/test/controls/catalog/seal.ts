import { control } from "../control.ts";

export const seal = [
  control({
    edits: [
      {
        file: "src/seal/session-markers.ts",
        find: "    if ((yield* recordedMarker(sessionID)) !== sealId) {",
        replace: "    if ((yield* recordedMarker(sessionID)) === undefined) {",
      },
    ],
    guards: [
      {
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
        find: / {8}yield\* read\(`the marker of \$\{sessionID\}`, recordedMarker\(sessionID\)\)\n/u,
        replace: "        yield* recordedMarker(sessionID)\n",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "the subagent hooks return within 10 seconds when the host never answers: the launch goes as sent, and its result is left to the review's reconciliation",
      },
      {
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
  control({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: "    return yield* lookup<HookDeadlinePassed, never>(sessionID, (waited, wait) =>\n      wait.pipe(beforeHookDeadline(waited))\n    );",
        replace:
          "    return yield* lookup<HookDeadlinePassed, unknown>(\n      sessionID,\n      (waited, wait) => wait.pipe(beforeHookDeadline(waited)),\n      records\n        .list()\n        .pipe(\n          Effect.map((seals) =>\n            seals.find(\n              (s) =>\n                !s.reportedAt &&\n                s.children.some((ch) => ch.session === sessionID)\n            )\n          )\n        )\n    );",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a dispatched session whose Liaison was taken over finds its review on a hook path by its hint, without a scan, even after a restart",
      },
    ],
    id: "H3",
    mutation:
      "a hook's lookup of a dispatched session's review falls back to scanning the store when no hint names it",
    rule: "no hook scans the store: a dispatched session a takeover left behind is found by its session hint (plan R6, lockless O(1) reads)",
  }),
  control({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: / {6}\? read\(`the seal \$\{id\}`, records\.find\(id\)\)\.pipe\(/u,
        replace: "      ? records.find(id).pipe(",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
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
