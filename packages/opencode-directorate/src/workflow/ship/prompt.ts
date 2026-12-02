import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";

import type { MessageId, SessionId } from "../../platform/host-id.ts";
import { Host, Mailroom } from "../../platform/platform.ts";
import type { RequestId } from "../../platform/platform.ts";
import { ShipDesk } from "./desk.ts";
import { shipMark } from "./evidence.ts";
import type { ShipState } from "./state.ts";

const ADMISSION_CAP = Duration.seconds(20);

export class AdmissionTimedOut extends Schema.TaggedError<
  AdmissionTimedOut,
  { readonly brand: unique symbol }
>()("AdmissionTimedOut", { message: Schema.String }) {}

export class AdmissionAbandoned extends Schema.TaggedError<
  AdmissionAbandoned,
  { readonly brand: unique symbol }
>()("AdmissionAbandoned", { message: Schema.String }) {}

export class PromptGone extends Schema.TaggedError<
  PromptGone,
  { readonly brand: unique symbol }
>()("PromptGone", { message: Schema.String }) {}

const isUncertainAdmission = Schema.is(
  Schema.Union([AdmissionTimedOut, AdmissionAbandoned])
);

export const uncertainAdmission = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterrupts(cause) ||
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => true,
    onSome: isUncertainAdmission,
  });

const MARKER =
  "Directorate Ship continuation marker. It does not request any action on its own.";

const awaitAtMost = <A, E, L>(
  detachedHostSend: Fiber.Fiber<A, E>,
  joinDeadline: Duration.Input,
  late: () => L
) =>
  Fiber.join(detachedHostSend).pipe(
    Effect.timeoutOrElse({
      duration: joinDeadline,
      orElse: () => Effect.fail(late()),
    })
  );

const promptFor = (host: Host["Service"], desk: ShipDesk["Service"]) => {
  const { closing, invocations } = desk;

  const marker = (sessionID: SessionId, state: ShipState, id: MessageId) =>
    host.session.synthetic({
      description: `Directorate ship: ${state.reason}`,
      id,
      metadata: shipMark(state.id),
      sessionID,
      text: MARKER,
    });

  const prompt = (
    sessionID: SessionId,
    state: ShipState,
    id: MessageId,
    text: string,
    requestId: RequestId | undefined
  ) =>
    Effect.suspend(() => {
      const invocation = requestId && invocations.read(requestId);

      if (!invocation) {
        return Effect.fail(
          new PromptGone({ message: "The ship command's prompt is gone." })
        );
      }

      return Effect.raceFirst(
        host.session.prompt({
          ...invocation.prompt,
          delivery: invocation.delivery,
          id,
          metadata: shipMark(state.id),
          sessionID,
          text,
        }),
        Deferred.await(closing).pipe(
          Effect.andThen(
            Effect.fail(
              new AdmissionAbandoned({
                message:
                  "The Directorate reloaded before OpenCode answered the admission.",
              })
            )
          )
        )
      );
    });

  return { marker, prompt };
};

const make = Effect.gen(function* makeShipPrompt() {
  const host = yield* Host;
  const mailroom = yield* Mailroom;
  const desk = yield* ShipDesk;

  const capped = <A, E>(automaticHostSend: Effect.Effect<A, E>) =>
    mailroom.detach(automaticHostSend).pipe(
      Effect.flatMap((detachedHostSend) =>
        awaitAtMost(
          detachedHostSend,
          ADMISSION_CAP,
          () =>
            new AdmissionTimedOut({
              message: `OpenCode did not answer the admission within ${Duration.toSeconds(ADMISSION_CAP)} seconds.`,
            })
        )
      )
    );

  return { ...promptFor(host, desk), capped };
});

export class ShipPrompt extends Context.Service<
  ShipPrompt,
  Effect.Success<typeof make>
>()("directorate/ShipPrompt") {
  static readonly layer = Layer.effect(ShipPrompt, make);
}
