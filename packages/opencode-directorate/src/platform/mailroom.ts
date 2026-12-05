import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
  Scope,
} from "effect";
import type { Duration } from "effect";
import type { AnyActorLogic } from "xstate";

import { ActivationIdSchema } from "#platform/activation-id.ts";
import { ChangeBulletin, WriterClaims } from "#platform/claims.ts";
import {
  ActivationDesk,
  activationDesk,
  activationMachine,
} from "#platform/mailroom/activation/machine/machine.ts";
import {
  isActivationActive,
  isActivationDrained,
  isActivationOpen,
  isActivationOpenOrFenced,
  isActivationQuiet,
  isStandDownComplete,
} from "#platform/mailroom/activation/machine/selectors.ts";
import type { ActivationSnapshot } from "#platform/mailroom/activation/machine/selectors.ts";
import { activationRegistration } from "#platform/mailroom/activation/registration.ts";
import { CLOSE_DEADLINE, TOOL_DEADLINE } from "#platform/mailroom/deadlines.ts";
import { inspection } from "#platform/mailroom/inspect.ts";
import { keyedActorFamily } from "#platform/mailroom/keyed-actor-family.ts";
import type { FamilySpec } from "#platform/mailroom/keyed-actor-family.ts";
import { postedWorkIn } from "#platform/mailroom/posted-work.ts";
import {
  channelOf,
  RequestIdSchema,
} from "#platform/mailroom/reply-channel.ts";

export { CLOSE_DEADLINE, TOOL_DEADLINE } from "#platform/mailroom/deadlines.ts";

export { inspection } from "#platform/mailroom/inspect.ts";

export {
  AskTimedOut,
  ClaimContested,
  MailroomClosed,
  NotAdmitted,
  WriterStopped,
} from "#platform/mailroom/request-failures.ts";

export type { MailroomError } from "#platform/mailroom/request-failures.ts";

const makeActivationScopes = Effect.gen(function* activationScopes() {
  const claims = yield* WriterClaims;
  const bulletin = yield* ChangeBulletin;
  const epoch = ActivationIdSchema.make(crypto.randomUUID());
  const root = yield* Scope.make();
  const afterDrain = yield* Scope.make();
  const lifetime = yield* Scope.make();
  const deadLetterCount = yield* Ref.make(0);
  const registration = yield* activationRegistration;
  const postedWork = yield* postedWorkIn(root);

  let count = 0;
  const nextId = () => RequestIdSchema.make(`${epoch}:${(count += 1)}`);

  return {
    afterDrain,
    bulletin,
    claims,
    deadLetterCount,
    epoch,
    lifetime,
    nextId,
    postedWork,
    registration,
    root,
  };
});

type ActivationScopes = Effect.Success<typeof makeActivationScopes>;

const controlActivation = (scopes: ActivationScopes) =>
  Effect.gen(function* activationControl() {
    const { claims, epoch, lifetime, registration } = scopes;

    const activation = yield* createEffectActor(activationMachine).pipe(
      Effect.provideService(
        ActivationDesk,
        ActivationDesk.of(activationDesk(registration.drain))
      ),
      Effect.provideService(Scope.Scope, lifetime)
    );

    const tellActivation = (event: Parameters<typeof activation.send>[0]) =>
      Effect.suspend(() =>
        isActivationActive(activation.getSnapshot())
          ? sendAndAwait(activation, event).pipe(Effect.ignore)
          : Effect.void
      );

    const refusing = claims
      .isFenced(epoch)
      .pipe(
        Effect.map(
          (fenced) => fenced || !isActivationOpen(activation.getSnapshot())
        )
      );

    const until = (pass: (snapshot: ActivationSnapshot) => boolean) =>
      waitFor(activation, pass).pipe(
        Effect.catchTag("ActorStoppedError", () => Effect.void),
        Effect.asVoid
      );

    const fence = claims
      .fence(epoch)
      .pipe(Effect.andThen(tellActivation({ type: "FENCE" })));

    return {
      drained: until(isActivationDrained),
      fence,
      isQuiet: () => isActivationQuiet(activation.getSnapshot()),
      opened: until(isActivationOpenOrFenced).pipe(
        Effect.andThen(
          Effect.sync(
            () =>
              isActivationActive(activation.getSnapshot()) &&
              isActivationOpen(activation.getSnapshot())
          )
        )
      ),
      refusing,
      resume: tellActivation({ type: "RESUME" }),
      suspend: tellActivation({ type: "SUSPEND" }).pipe(
        Effect.andThen(until(isStandDownComplete))
      ),
      taking: refusing.pipe(Effect.map((refused) => !refused)),
    };
  });

type ActivationControl = Effect.Success<ReturnType<typeof controlActivation>>;

const closeActivation = (
  scopes: ActivationScopes,
  control: ActivationControl
) =>
  Effect.gen(function* close() {
    const {
      afterDrain,
      claims,
      epoch,
      lifetime,
      postedWork,
      registration,
      root,
    } = scopes;

    const { drained, fence } = control;

    yield* registration.closeIngress;
    yield* fence;

    const finishing = yield* drained.pipe(
      Effect.andThen(
        postedWork.awaitCallbacks.pipe(Effect.timeoutOption(CLOSE_DEADLINE))
      ),
      Effect.andThen(Scope.close(root, Exit.void)),
      Effect.andThen(claims.releaseAll(epoch)),
      Effect.andThen(
        Effect.sync(() => {
          inspection().settled.delete(epoch);
        })
      ),
      Effect.ensuring(Scope.close(afterDrain, Exit.void)),
      Effect.ensuring(Scope.close(lifetime, Exit.void)),
      Effect.uninterruptible,
      Effect.forkDetach
    );

    const finished = yield* Fiber.join(finishing).pipe(
      Effect.timeoutOption(CLOSE_DEADLINE)
    );

    if (Option.isNone(finished)) {
      yield* Effect.logWarning(
        "[directorate] closing the mailroom took longer than 30 seconds; its writers finish in the background and keep their claims until they stop"
      );
    }
  });

const acquireActivation = Effect.gen(function* activationRuntime() {
  const scopes = yield* makeActivationScopes;
  const control = yield* controlActivation(scopes);
  const probe = () => scopes.registration.isQuiescent(control.isQuiet);

  inspection().settled.set(scopes.epoch, probe);
  yield* Effect.addFinalizer(() => closeActivation(scopes, control));

  return { ...scopes, ...control, isQuiescent: Effect.sync(probe) };
});

export type ActivationRuntime = Effect.Success<typeof acquireActivation>;

const make = (runtime: ActivationRuntime) => {
  const afterDrain: Scope.Scope = runtime.afterDrain;

  return {
    afterDrain,
    beforeClose: runtime.registration.beforeClose,
    channel: <A, E>(deadline: Duration.Input = TOOL_DEADLINE) =>
      Effect.sync(() => channelOf<A, E>(deadline)),
    detach: <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.forkIn(effect, runtime.root),
    drained: runtime.drained,
    epoch: runtime.epoch,
    fence: runtime.fence,
    isQuiescent: runtime.isQuiescent,
    opened: runtime.opened,
    resume: runtime.resume,
    suspend: runtime.suspend,
    taking: runtime.taking,
    watch: runtime.registration.watch,
  };
};

const makeFamilyRegistrar = (office: ReturnType<typeof keyedActorFamily>) => ({
  register: <TLogic extends AnyActorLogic, K, HE, HR = never>(
    spec: FamilySpec<TLogic, K, HE, HR>
  ) => office(spec),
});

export class KeyedActorFamily extends Context.Service<
  KeyedActorFamily,
  ReturnType<typeof makeFamilyRegistrar>
>()("directorate/KeyedActorFamily") {}

const makeTelemetry = (runtime: ActivationRuntime) => ({
  deadLetters: Ref.get(runtime.deadLetterCount),
});

export class MailroomTelemetry extends Context.Service<
  MailroomTelemetry,
  ReturnType<typeof makeTelemetry>
>()("directorate/MailroomTelemetry") {}

export class Mailroom extends Context.Service<
  Mailroom,
  ReturnType<typeof make>
>()("directorate/Mailroom") {
  static readonly layer = Layer.effectContext(
    acquireActivation.pipe(
      Effect.map((runtime) => {
        const room = make(runtime);

        return Context.make(Mailroom, room).pipe(
          Context.add(
            KeyedActorFamily,
            makeFamilyRegistrar(keyedActorFamily(runtime))
          ),
          Context.add(MailroomTelemetry, makeTelemetry(runtime))
        );
      })
    )
  );
}
