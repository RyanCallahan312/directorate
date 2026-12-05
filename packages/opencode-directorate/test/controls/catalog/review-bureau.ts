import { control, regression } from "../control.ts";

export const reviewBureau = [
  control({
    edits: [
      {
        file: "src/workflow/review/door.ts",
        find: "const committed = yield* base.commit(sealId, staged.value);",
        replace:
          "const committed = { seal: staged.value.revision?.seal ?? staged.value.seal, version: undefined };",
      },
    ],
    guards: [
      {
        failure: "second command",
        file: "test/review-services/review-actor.test.ts",
        title:
          "interrupting a transaction before commit leaves the old pair and the actor serves its next command",
      },
    ],
    id: "P1",
    mutation:
      "a door job hands the actor the revision it staged without committing it, and the actor adopts it",
    rule: "Invariant W: a Review transition adopts only what its durable commit wrote (plan §7 control 1)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/observer/machine.ts",
        find: `local: {
          invoke: {
            onDone: ({ event }) =>
              isDone(event.output)
                ? { target: "#observer.ended" }
                : { target: "#observer.locating" },`,
        replace:
          'local: {\n          invoke: {\n            onDone: { target: "#observer.ended" },',
      },
    ],
    guards: [
      {
        failure: "stopped before completing",
        file: "test/machine-routing/observer.ts",
        title:
          "routing: observer locates again after a writer moves and ends when no work remains",
      },
    ],
    id: "D8",
    mutation:
      "the observer machine ends its observation when the writer it follows stops, instead of locating the review's next writer",
    rule: "an observer can continue following committed records after its local writer stops (Directive 8)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/active-seal.ts",
        find: "          holder !== undefined || Option.isSome(local) || bound.has(sealId)",
        replace: "          Option.isSome(local) || bound.has(sealId)",
      },
    ],
    guards: [
      {
        failure: "held by another activation",
        file: "test/controls/fixtures/boundaries.test.ts",
        title: "retention sees a Review held by another activation",
      },
    ],
    id: "D9",
    mutation:
      "`claimed` ignores the process-wide Claims table: only this activation's actor or bound sessions count",
    rule: "retention never removes a review with a live writer anywhere in the process (Directive 9)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/session-ports.ts",
        find: "          onSome: (clear) => clear(owner, seal.id),",
        replace: "          onSome: () => base.removeMarkerIf(owner, seal.id),",
      },
    ],
    guards: [
      {
        failure: "Expected values to be strictly deep-equal:",
        file: "test/dispatch-services/binding-markers.test.ts",
        title:
          "closing releases the seal's hints and clears only its own marker, including after Binding registers",
      },
    ],
    id: "L5",
    mutation:
      "a review's epilogue removes its owner's marker itself (read, compare, remove, in its own activation) instead of through the session's Binding, which serializes every write of it process-wide",
    rule: "an old review's epilogue never erases a newer review's marker (Directive lead 5)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: `Context.add(
          LaunchOrigins,
          reviewLaunches(
            office.keys,
            office.actor,
            claims,
            hints,
            base.store,
            nextRequest
          )
        ),`,
        replace: `Context.add(
          LaunchOrigins,
          ((launches) => ({
            ...launches,
            takeOrigin: (call) => launches.takeOrigin(call).pipe(
              Effect.tap((id) => id === undefined
                ? Effect.void
                : Stream.runHead(office.observe(id)).pipe(Effect.ignore))
            ),
          }))(reviewLaunches(
            office.keys, office.actor, claims, hints, base.store, nextRequest
          ))
        ),`,
      },
    ],
    guards: [
      {
        failure: "origin lookup does not claim an unheld Review",
        file: "test/controls/fixtures/boundaries.test.ts",
        title: "taking an unheld launch origin does not start a Review writer",
      },
    ],
    id: "F1",
    mutation:
      "`takeOrigin` tries to start a local writer for the review named by a launch hint before answering",
    rule: "a hook's origin lookup never brings a review up or claims it (final audit defect 1; plan §2.3, R6)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/prefix.ts",
        find: `beforeHookDeadline(\`the settings of \${directory}\`),`,
        replace: "",
      },
    ],
    guards: [
      {
        failure:
          "session.context returned within 10s of the test clock (took longer)",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "the Liaison's settings line read from a disk that never answers returns within 10 seconds, without the line",
      },
    ],
    id: "Q3b",
    mutation:
      "the session prefix reads the Liaison's settings from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: the unfrozen settings line is read within the deadline (acceptance audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/prefix.ts",
        find: "          yield* restrictUnconfirmedRequest(event);\n",
        replace: "",
      },
    ],
    guards: [
      {
        failure:
          "a review not resolved in time offers only the tools kept at lockdown",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for an unlocked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
      {
        failure:
          "a review not resolved in time offers only the tools kept at lockdown",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for a locked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q4b",
    mutation:
      "a Directorate agent's request whose review cannot be resolved in time goes with every tool and no notice",
    rule: "budget enforcement fails closed: a Directorate agent's request whose review the hook cannot resolve in time is built as at lockdown (acceptance audit defect 4)",
  }),
  regression({
    edits: [
      {
        file: "src/workflow/review/session-ports.ts",
        find: "    hinted,\n    hintedSeal: base.hintedSeal,\n",
        replace: "    hinted: base.hinted,\n    hintedSeal: base.hintedSeal,\n",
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
          "a Directorate agent's request for a locked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q4c",
    mutation:
      "a hook looks the session's review up on the host and the disk even when the review its hint names runs here",
    rule: "the common case never waits: a hook decides from the hinted review's live actor, with no host or disk read (acceptance audit defect 4)",
  }),
];
