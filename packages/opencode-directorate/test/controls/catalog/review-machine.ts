import { regression } from "../control.ts";

export const reviewMachine = [
  regression({
    edits: [
      {
        file: "src/workflow/review/machine/machine.ts",
        find: "    LAUNCH: ({ context, event }) => ({ context: recordLaunch(context, event) }),\n",
        replace: "",
      },
    ],
    guards: [
      {
        failure:
          "every event the Review machine can be sent is handled, or exempted by a named rule, in each of its configurations",
        file: "test/machine-checks/machines-matrix.test.ts",
        title:
          "every event the Review machine can be sent is handled in every configuration it can be in, or cannot arrive there",
      },
    ],
    id: "M1",
    mutation:
      "the Review machine's root `LAUNCH` handler is removed: the event is dropped in every state",
    rule: "every event a live machine can be sent is handled in every configuration, or provably cannot arrive (the event × state matrix)",
  }),
  regression({
    compile: {
      code: 2344,
      negative: "test/controls/fixtures/nested-requirements-negative.ts.txt",
      operation: "Effect.Services<typeof start>",
      positive: "test/controls/fixtures/nested-requirements-positive.ts.txt",
    },
    edits: [],
    guards: [],
    id: "SP1",
    mutation: "omit the service required by the nested registered invocation",
    rule: "createEffectActor infers dependencies from a path-literal config's registered action and invocation",
  }),
];
