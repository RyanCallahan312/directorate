import { control, regression } from "../control.ts";

export const shipMachine = [
  regression({
    compile: {
      code: 2322,
      negative:
        "test/controls/fixtures/ship-machine/kernel-boot-negative.ts.txt",
      operation: "boot: epoch",
      positive:
        "test/controls/fixtures/ship-machine/kernel-boot-positive.ts.txt",
    },
    edits: [],
    guards: [],
    id: "KBOOT",
    mutation: "use an activation epoch as a Ship boot",
    rule: "a Ship run cannot use an activation epoch as its boot",
  }),
  regression({
    compile: {
      code: 2322,
      negative:
        "test/controls/fixtures/ship-machine/kernel-write-negative.ts.txt",
      operation: 'adopted: Context["version"] = observed',
      positive:
        "test/controls/fixtures/ship-machine/kernel-write-positive.ts.txt",
    },
    edits: [],
    guards: [],
    id: "KWRITE",
    mutation:
      "use an epoch with the same numeric value as an ordered Ship write",
    rule: "a Ship write number is neither an epoch nor a Records store version",
  }),
  control({
    edits: [
      {
        file: "src/platform/stored.ts",
        find: 'Schema.Finite.pipe(Schema.brand("EpochMillis"))',
        replace: 'Schema.Int.pipe(Schema.brand("EpochMillis"))',
      },
    ],
    guards: [
      {
        failure: "accept legacy finite epoch",
        file: "test/arbitraries.test.ts",
        title:
          "the epoch codec round-trips every legacy finite edge without projecting through Date",
      },
    ],
    id: "KEPOCH",
    mutation: "reject fractional and unsafe stored epochs",
    rule: "the epoch brand preserves the legacy finite domain, not just integers",
  }),
  regression({
    edits: [
      {
        file: "src/workflow/ship/machine/job-routing.ts",
        find: "write && write.version > context.version",
        replace: "write",
      },
    ],
    guards: [
      {
        failure: "older write must not be adopted",
        file: "test/machine-checks/machine-routing.test.ts",
        title:
          "Ship adopts only strictly newer write completions even when they arrive in reverse order",
      },
    ],
    id: "KADOPT",
    mutation: "adopt every Ship write completion including an older one",
    rule: "only a strictly newer Ship write replaces the adopted state",
  }),
  regression({
    compile: {
      code: 2344,
      negative:
        "test/controls/fixtures/ship-machine/nested-requirements-negative.ts.txt",
      operation: "Effect.Services<typeof start>",
      positive:
        "test/controls/fixtures/ship-machine/nested-requirements-positive.ts.txt",
    },
    edits: [],
    guards: [],
    id: "SP1",
    mutation: "omit the service required by the nested registered invocation",
    rule: "createEffectActor infers dependencies from a path-literal config's registered action and invocation",
  }),
  regression({
    edits: [
      {
        file: "src/workflow/ship/machine/progress.ts",
        find: /(?<parent>preemptible:\s*\{\s*)always:\s*\(\{\s*context\s*\}\)\s*=>\s*deleting\(context\)\s*\?\s*\{\s*target:\s*"[^"]+"\s*\}\s*:\s*undefined,\s*/u,
        replace: "$<parent>",
      },
    ],
    guards: [
      {
        failure: "[SP3a]",
        file: "test/ship-lifecycle/ship-inbox.test.ts",
        title:
          "Ship deletion supersedes exactly the preemptible busy leaves and queues behind protected work",
      },
    ],
    id: "SP3a",
    mutation: "a pending deletion does not preempt an interruptible wait",
    rule: "only the preemptible parent gives way to a queued deletion",
  }),
  regression({
    edits: [
      {
        file: "src/workflow/ship/machine/progress.ts",
        find: "      committing: {\n        invoke:",
        replace:
          '      committing: {\n        always: ({ context }) => deleting(context) ? transfer(continueJob(context, { intent: "Supersede" })) : undefined,\n        invoke:',
      },
    ],
    guards: [
      {
        failure: "[SP3b]",
        file: "test/ship-lifecycle/ship-inbox.test.ts",
        title:
          "Ship deletion supersedes exactly the preemptible busy leaves and queues behind protected work",
      },
    ],
    id: "SP3b",
    mutation: "a pending deletion preempts an in-flight commit",
    rule: "a protected commit is not abandoned for a deletion",
  }),
  regression({
    edits: [
      {
        file: "src/workflow/ship/machine/progress.ts",
        find: "          enq(actions.supersede, { job: jobOf(context), self });",
        replace:
          "          enq(actions.supersede, { job: context.inbox[0] ?? jobOf(context), self });",
      },
    ],
    guards: [
      {
        failure: "the superseded reply belongs to the interrupted move",
        file: "test/ship-lifecycle/ship-inbox.test.ts",
        title:
          "Ship MOVED then DELETED witnesses abandoning and restore as well as the live reply and removal route",
      },
    ],
    id: "SP7",
    mutation: "abandoning answers the queued deletion instead of the held job",
    rule: "the live superseded reply belongs to the job that gave way",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/machine/assessing.ts",
        find: "        return transfer(\n          commit(\n            context,\n            value.value.superseded\n              ? unqueued(submittedShip, value.value.superseded)\n              : paused(submittedShip, UNCONFIRMED_PROMPT_REASON)\n          )\n        );",
        replace:
          '        if (!value.value.superseded) {\n          return transfer(continueJob({ ...context, rulings: [] }, { input: { id: inbox.id, intent: input.ship, manual: false, submitted: submittedShip, text: plan.text }, intent: "SubmitInput" }));\n        }\n\n        return transfer(commit(context, unqueued(submittedShip, value.value.superseded)));',
      },
    ],
    guards: [
      {
        failure:
          "an admission a prior boot left uncertain, which the history does not show, is never sent again",
        file: "test/plugin-ship/reload.test.ts",
        title:
          "/directorate-ship does not requeue a possibly cancelled fix after a crash",
      },
      {
        failure: "no input is sent while an earlier one may still be queued",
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
        file: "src/workflow/ship/machine/context.ts",
        find: "        always: ({ context }) => {\n          const [next, ...rest] = context.renders;",
        replace:
          "        always: ({ context, self }) => {\n          const [next, ...rest] = context.renders;",
      },
      {
        file: "src/workflow/ship/machine/context.ts",
        find: "          return next\n            ? {\n                context: { ...context, renders: rest },",
        replace:
          "          return next && !isWriterSubmitting(self)\n            ? {\n                context: { ...context, renders: rest },",
      },
      {
        file: "src/workflow/ship/machine/context.ts",
        find: '          RENDER_PLAN: ({ event }) => ({\n            input: { entries: event.entries, requestId: event.requestId },\n            target: "checking",\n          }),',
        replace:
          '          RENDER_PLAN: ({ context, event, self }) =>\n            isWriterSubmitting(self)\n              ? { context: { ...context, renders: [...context.renders, event] } }\n              : {\n                  input: { entries: event.entries, requestId: event.requestId },\n                  target: "checking",\n                },',
      },
    ],
    guards: [
      {
        failure: "the host assembled one request mid-admission",
        file: "test/plugin-core/ship-actor.test.ts",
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
        file: "src/workflow/ship/machine/machine.ts",
        find: "RECONCILE: ({ context }) => ({\n  context: { ...context, due: { reconcile: true } },\n}),",
        replace: `RECONCILE: ({ context, self }) =>
          self.getSnapshot().hasTag("busy")
            ? undefined
            : { context: { ...context, due: { reconcile: true } } },`,
      },
    ],
    guards: [
      {
        failure:
          "exactly one reconciliation followed the watch job, for the gap",
        file: "test/plugin-core/ship-actor.test.ts",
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
        file: "src/workflow/ship/machine/selectors.ts",
        find: "[...(unstarted && job !== undefined ? [job] : []), ...inbox].flatMap(",
        replace: "[...(unstarted && job !== undefined ? [job] : [])].flatMap(",
      },
    ],
    guards: [
      {
        failure: "the notice that waited in its inbox is recorded",
        file: "test/ship-lifecycle/ship-handover.test.ts",
        title:
          "a reload while a ship's job still reads and another event waits in its inbox hands both to the next activation's ship, which records them",
      },
      {
        failure: "the event is handed over",
        file: "test/ship-lifecycle/ship-yield.test.ts",
        title:
          "a ship stopped with ENQUEUED (a subagent's notice queued) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        failure: "the event is handed over",
        file: "test/ship-lifecycle/ship-yield.test.ts",
        title:
          "a ship stopped with IDLE (background subagents seen) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        failure: "the event is handed over",
        file: "test/ship-lifecycle/ship-yield.test.ts",
        title:
          "a ship stopped with MOVED (the session moved elsewhere) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        failure: "the event is handed over",
        file: "test/ship-lifecycle/ship-yield.test.ts",
        title:
          "a ship stopped with SETTLED (its queued input cancelled) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        failure: "the event is handed over",
        file: "test/ship-lifecycle/ship-yield.test.ts",
        title:
          "a ship stopped with TERMINAL (its turn failed) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        failure: "the event is handed over",
        file: "test/ship-lifecycle/ship-yield.test.ts",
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
