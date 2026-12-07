import { RuleTester } from "oxlint/plugins-dev";

import { noTargetOutsideMachineRule } from "./no-target-outside-machine.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

tester.run(
  "directorate/no-target-outside-machine",
  noTargetOutsideMachineRule,
  {
    invalid: [
      {
        code: 'import { createMachine } from "xstate"; const followed = (target: "adopting" | "unheld") => ({ target }); createMachine({ initial: "unheld", states: { unheld: { always: () => followed("adopting") }, adopting: {} } });',
        errors: [{ messageId: "target" }],
      },
      {
        code: 'const target = "#observer.ended"; const choose = () => ({ target });',
        errors: [{ messageId: "target" }],
      },
      {
        code: 'import { setup } from "xstate"; const kit = setup({}); const ready = { on: { GO: { ["target"]: "ended" } } }; kit.createMachine({ initial: "ready", states: { ready, ended: {} } });',
        errors: [{ messageId: "target" }],
      },
      {
        code: 'import { createMachine as make } from "xstate"; const resume = { target: "resting" } as const; const next = resume; function choose() { return next; } make({ initial: "resting", states: { resting: { on: { NEXT: choose } } } });',
        errors: [{ messageId: "target" }],
      },
      {
        code: "const follow = <T>(value: T) => ({ target: select(value) } satisfies TransitionConfig<T>);",
        errors: [{ messageId: "target" }],
      },
    ],
    valid: [
      'import { setup } from "xstate"; const chart = setup({}).createMachine({ states: { open: { always: ({ context }) => context.done ? { target: "ended" } : undefined } } });',
      'import { createStateConfig } from "xstate"; const region = createStateConfig({ on: { MOVE: { target: "#observer.open" } } });',
      'import { setup } from "xstate"; const region = setup({}).createStateConfig("live.progress", { always: { target: "busy" } });',
      'import { createStateConfig as state } from "xstate"; const region = state<Events>({ on: { MOVE: { target: ".idle" } } } satisfies Region);',
      'import { createMachine as make } from "xstate"; const draft = { target: "branch" }; const context = () => ({ on: { SELECT: draft }, copy: () => ({ target: "archive" }) }); make({ context, initial: "idle", states: { idle: {} } });',
      'import { createMachine as make } from "./domain.ts"; const draft = { target: "branch" }; make({ on: { SELECT: () => draft } });',
      'const repair = (target: Target) => ({ target: Target.make({ ...target, commit: "head" }) });',
      'const repair = (target: Target) => ({ context, input, target: Target.make({ ...target, commit: "head" }) });',
      'const delivery = { target: "production" }; const describe = (): { target: string } => ({ target: "archive" });',
      "const listing = { exportedAt: Time.make(clock), target: seal.target.kind };",
      "const Previous = Schema.Struct({ target: Schema.optionalKey(Schema.toEncoded(Target)) });",
    ],
  }
);
