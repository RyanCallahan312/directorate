import assert from "node:assert/strict";
import { test } from "node:test";

import { sourceRoot, withFixtures } from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { actorWaits } from "./architecture-semantic-waits.ts";

const file = "workflow/review/branch-probe.ts";

const probe = `import { createEffectLogic } from "@xstate/effect";
import { Effect, Fiber, Option, Schema } from "effect";
import { NotifySealedShip as Notify } from "./binding/ports.ts";
import { IntentRecoverySchema, ShipNoticeSchema } from "./binding/intent.ts";
import { BackgroundWrite } from "../../seal/door.ts";
import { Seal } from "../../seal/record.ts";
import { ReviewDoor } from "../../seal/sessions.ts";
const Input = Schema.Struct({ notice: ShipNoticeSchema, recovery: IntentRecoverySchema, seal: Seal, ready: Schema.Boolean });
type Input = typeof Input.Type;
const idle = () => Effect.void;
const work = (input: Input, send: Notify["Service"]) => {
  const handlers = { KickoffNotice: () => idle, NoShipNotice: () => idle, RecheckNotice: () => idle };
  return ShipNoticeSchema.match(input.notice, {
    ...handlers,
    RecheckNotice() { return () => send(input.seal); },
  });
};
export const lazy = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => Effect.succeed(work(input, send))),
  schemas: { input: Input },
});
export const invoked = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => work(input, send)()), // ask
  schemas: { input: Input },
});
export const overwritten = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => {
    const handlers = { KickoffNotice: idle, NoShipNotice: idle, RecheckNotice: idle };
    const replaced = { RecheckNotice: () => send(input.seal) };
    return ShipNoticeSchema.match(input.notice, { ...replaced, ...handlers });
  }),
  schemas: { input: Input },
});
export const spread = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => { // ask
    const handlers = { KickoffNotice: idle, NoShipNotice: idle, RecheckNotice: idle };
    const RecheckNotice = () => send(input.seal);
    return ShipNoticeSchema.match(input.notice, { ...handlers, ...{ RecheckNotice } });
  }),
  schemas: { input: Input },
});
export const shadow = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => {
    const shadow: Pick<typeof ShipNoticeSchema, "match"> = { match: () => { throw new Error("not a schema matcher"); } };
    return shadow.match(input.notice, { KickoffNotice: idle, NoShipNotice: idle, RecheckNotice: () => send(input.seal) });
  }),
  schemas: { input: Input },
});
export const recovery = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => IntentRecoverySchema.match(input.recovery, { // ask
    DiscardLostTakeover: () => idle,
    KeepPriorCustodyConflict: () => idle,
    RemoveUncommittedProposal: () => idle,
    ResumeCommittedBinding: () => () => send(input.seal),
  })()),
  schemas: { input: Input },
});
export const joined = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // join
    const send = yield* Notify.useSync((service) => service);
    const fiber = yield* Effect.forkDetach(send(input.seal));
    const other = yield* Effect.forkDetach(Effect.void);
    const group = input.ready ? [other] : [fiber, other];
    yield* Fiber.joinAll(group);
  }),
  schemas: { input: Input },
});
const inert = () => Effect.succeed({ afterHandled: Effect.void, settled: Effect.void });
const post = (input: Input, door: ReviewDoor["Service"]) =>
  door.post(input.seal.id, BackgroundWrite.make({}), () => Effect.succeed({ out: undefined }), () => Effect.void);
export const afterHandled = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // completion
    const door = yield* ReviewDoor;
    const conditional = yield* (input.ready ? inert() : post(input, door));
    yield* conditional.afterHandled;
  }),
  schemas: { input: Input },
});
export const settled = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // completion
    const door = yield* ReviewDoor;
    const chosen = yield* Option.match(Option.some(input.ready), { onSome: inert, onNone: () => post(input, door) });
    yield* chosen.settled;
  }),
  schemas: { input: Input },
});
`;

const waits = (text: string) =>
  withFixtures({ [file]: text }, (project) =>
    actorWaits(
      project,
      sourceRoot,
      semanticFiles(project, sourceRoot),
      new Set([file])
    )
  );

test("G5 preserves lazy branch results until invocation or completion", () => {
  const rows = waits(probe);

  const expected = probe
    .split("\n")
    .flatMap((line, i) =>
      /\/\/ (?:ask|join|completion)$/u.test(line) ? [i + 1] : []
    );

  assert.deepEqual(
    rows
      .filter((row) => row.file === file && row.insideActor && !row.allowed)
      .map(({ line }) => line)
      .toSorted((a, b) => a - b),
    expected
  );
});

test("G5 refuses a real match whose handler can be replaced by an opaque spread", () => {
  const ambiguous = `${probe}
declare const opaque: { RecheckNotice?: typeof idle };
export const ambiguous = createEffectLogic({
  effect: ({ input }) => ShipNoticeSchema.match(input.notice, {
    KickoffNotice: idle, NoShipNotice: idle, RecheckNotice: idle, ...opaque,
  }),
  schemas: { input: Input },
});
`;

  assert.throws(() => waits(ambiguous), /G5 cannot resolve match handler/u);
});
