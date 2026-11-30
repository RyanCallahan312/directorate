import { control } from "../control.ts";

export const shipMachine = [
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "                  return commit(\n                    context,\n                    value.value.superseded\n                      ? unqueued(submittedShip, value.value.superseded)\n                      : paused(submittedShip, unconfirmed)\n                  );",
        replace:
          '                  if (!value.value.superseded) {\n                    return { context: { ...context, rulings: [], sending: true }, input: { id: inbox.id, intent: input.ship, manual: false, submitted: submittedShip, text: plan.text }, target: "submitting" };\n                  }\n\n                  return commit(context, unqueued(submittedShip, value.value.superseded));',
      },
    ],
    guards: [
      {
        file: "test/plugin-ship-reload.test.ts",
        title:
          "/directorate-ship does not requeue a possibly cancelled fix after a crash",
      },
      {
        file: "test/ship-handoff.property.test.ts",
        title:
          "ledger: process lost after admission, before acknowledgment; marker still queued: not re-sent (safe; needs delivery or the user)",
      },
    ],
    id: "P2a",
    mutation:
      "a restored ship whose automatic admission a prior boot left uncertain, and whose input the history does not show, submits it again",
    rule: "never resend after an uncertain admission: Ship's `admitting` (plan §7 control 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "                return next\n                  ? {\n                      context: { ...context, renders: rest },",
        replace:
          "                return next && !context.sending\n                  ? {\n                      context: { ...context, renders: rest },",
      },
      {
        file: "src/workflow/ship/actor.ts",
        find: '                RENDER_PLAN: ({ event }) => ({\n                  input: { entries: event.entries, requestId: event.requestId },\n                  target: "checking",\n                }),',
        replace:
          '                RENDER_PLAN: ({ context, event }) =>\n                  context.sending\n                    ? { context: { ...context, renders: [...context.renders, event] } }\n                    : {\n                        input: { entries: event.entries, requestId: event.requestId },\n                        target: "checking",\n                      },',
      },
    ],
    guards: [
      {
        file: "test/ship-actor.test.ts",
        title:
          "a render the host requests from inside an automatic admission is answered while the submission is still in flight",
      },
    ],
    id: "P6",
    mutation:
      "the `context` region holds every RENDER_PLAN while `progress` is submitting, as if renders queued behind the submission",
    rule: "a render is answered while the submission that triggered it is in flight: `context` is a parallel region (plan §7 control 6)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "    RECONCILE: ({ context }) => ({\n      context: { ...context, due: { reconcile: true } },\n    }),\n",
        replace: "",
      },
      {
        file: "src/workflow/ship/actor.ts",
        find: '              initial: "absent",\n              states: {\n                absent: {},',
        replace:
          '              on: {\n                RECONCILE: ({ context }) => ({\n                  context: { ...context, due: { reconcile: true } },\n                }),\n              },\n              initial: "absent",\n              states: {\n                absent: {},',
      },
    ],
    guards: [
      {
        file: "test/ship-actor.test.ts",
        title:
          "a gap in the host's event stream while a watch job is in flight is reconciled once, as soon as that job ends",
      },
    ],
    id: "D11",
    mutation:
      "Ship hears RECONCILE only while `progress` rests: one told while a job runs is dropped",
    rule: "a gap told to a busy ship stays due and is reconciled as soon as the job ends (Directive 11)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "    ...context.inbox,\n  ].flatMap((job) =>",
        replace: "  ].flatMap((job) =>",
      },
    ],
    guards: [
      {
        file: "test/ship-handover.test.ts",
        title:
          "a reload while a ship's job still reads and another event waits in its inbox hands both to the next activation's ship, which records them",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with ENQUEUED (a subagent's notice queued) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with IDLE (background subagents seen) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with MOVED (the session moved elsewhere) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with SETTLED (its queued input cancelled) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with TERMINAL (its turn failed) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with DELETED (the session deleted) still queued hands it to its successor, which ends as if it had been applied",
      },
    ],
    id: "F3a",
    mutation:
      "a ship being stopped hands its next writer only the job it was still reading for, dropping what its inbox held",
    rule: "a stopping ship hands every event its inbox admitted and never took up to the ship's next writer (final audit defect 3)",
  }),
];
