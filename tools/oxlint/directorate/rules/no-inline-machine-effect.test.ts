import { RuleTester } from "oxlint/plugins-dev";

import { noInlineMachineEffectRule } from "./no-inline-machine-effect.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const action = { messageId: "inlineAction" };
const spawn = { messageId: "inlineSpawn" };

tester.run("directorate/no-inline-machine-effect", noInlineMachineEffectRule, {
  invalid: [
    {
      code: 'import { setupEffect as setup } from "@xstate/effect"; import { Effect } from "effect"; setup({ on: { go: (args, queue) => queue(() => Effect.succeed(1)) } });',
      errors: [action],
    },
    {
      code: 'import * as XS from "@xstate/effect"; import * as Fx from "effect/Effect"; const setup = XS.setupEffect(); const go = (args, enq) => { const push = enq; push(() => { if (args.ready) return Promise.resolve(Fx.sync(run)); }); }; setup.createMachine({ on: { go } });',
      errors: [action],
    },
    {
      code: 'import { setupEffect, createEffectLogic as make } from "@xstate/effect"; const setup = setupEffect(); setup.createStateConfig({ entry: (args, enq) => enq.spawn(make(source)) });',
      errors: [spawn],
    },
    {
      code: 'import * as XS from "@xstate/effect"; const setup = XS.setupEffect().extend({}); const config = { entry: (args, enqueue) => { const { spawn: start } = enqueue; start(XS.createEffectEventStreamLogic(stream)); } }; setup.createMachine(config);',
      errors: [spawn],
    },
    {
      code: 'import { setupEffect } from "@xstate/effect"; import { Effect as Fx } from "effect"; setupEffect().createMachine({ entry: (args, enqueue) => enqueue(() => Fx.succeed(1).pipe(Fx.asVoid)) });',
      errors: [action],
    },
    {
      code: 'import { setupEffect } from "@xstate/effect"; import { Effect } from "effect"; const { void: discarded } = Effect; setupEffect().createMachine({ entry: (args, enq) => enq(() => discarded) });',
      errors: [action],
    },
  ],
  valid: [
    'import { setupEffect, createEffectLogic } from "@xstate/effect"; import { Effect } from "effect"; setupEffect().createMachine({ entry: (args, enq) => { enq(() => Effect.void.pipe(Effect.as(1))); enq.spawn(createEffectLogic(source)); } });',
    'import { setupEffect, createEffectLogic } from "@xstate/effect"; const child = createEffectLogic(source); setupEffect({ actors: { child }, actions: { run } }).createMachine({ entry: (args, push) => { push(args.actions.run, args); push.spawn(args.actors.child); } });',
    'import { setupEffect } from "elsewhere"; import { Effect as Fx } from "effect"; setupEffect().createMachine({ entry: (args, push) => push(() => Fx.succeed(1)) });',
    'import { setupEffect, createEffectLogic as make } from "@xstate/effect"; setupEffect().createMachine({ entry: (args, push) => { function example(push) { push.spawn(make(source)); } } });',
    'import { setupEffect } from "@xstate/effect"; import { Effect } from "effect"; setupEffect().createMachine({ entry: (args, push) => push(() => { function nested() { return Effect.succeed(1); } return { value: nested }; }) });',
    'import { setupEffect } from "@xstate/effect"; const cyclic = cyclic.extend({}); cyclic.createMachine({}); setupEffect().createMachine({ entry: (args, push) => push(() => { const cyclic = Promise.resolve(cyclic); return cyclic; }) });',
  ],
});
