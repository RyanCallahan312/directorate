import { Cause, Context, Deferred, Effect, Exit, Layer, Option } from "effect";

import { HOOK_DEADLINE, Mailroom } from "../../platform/platform.ts";
import type { RequestId } from "../../platform/platform.ts";
import { ShipCommandRefused } from "./command.ts";
import { retainInvocations } from "./invocations.ts";
import { isCommandJob, isEventJob, isHookJob, isRenderJob } from "./job.ts";
import type { Job } from "./job.ts";
import type { RenderReply } from "./logic.ts";

const SESSION_DELETED = "The session was deleted, and its ship with it.";

const replyChannels = Effect.gen(function* replyChannels() {
  const mailroom = yield* Mailroom;

  return {
    commands: yield* mailroom.channel<true, unknown>(),
    events: yield* mailroom.channel<true, never>(),
    hooks: yield* mailroom.channel<true, never>(HOOK_DEADLINE),
    renders: yield* mailroom.channel<Option.Option<RenderReply>, never>(
      HOOK_DEADLINE
    ),
  };
});

export class ShipReplies extends Context.Service<
  ShipReplies,
  Effect.Success<typeof replyChannels>
>()("directorate/ShipReplies") {
  static readonly layer = Layer.effect(ShipReplies, replyChannels);
}

const finishWith =
  (replies: ShipReplies["Service"]) =>
  (job: Job, exit: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      const { requestId } = job;

      if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) {
        return Effect.void;
      }

      if (isCommandJob(job.kind)) {
        return requestId
          ? replies.commands.reply(
              requestId,
              Exit.isSuccess(exit)
                ? Exit.succeed(true)
                : Exit.failCause(exit.cause)
            )
          : Effect.void;
      }

      const logged = Exit.isFailure(exit)
        ? Effect.logWarning(
            `[directorate] ${job.label}: ${Cause.pretty(exit.cause)}`
          )
        : Effect.void;

      const channel = isHookJob(job.kind) ? replies.hooks : replies.events;

      if (requestId && isRenderJob(job.kind)) {
        const replyWithoutReplacement = replies.renders.reply(
          requestId,
          Exit.succeed(Option.none())
        );

        return logged.pipe(Effect.andThen(replyWithoutReplacement));
      }

      return logged.pipe(
        Effect.andThen(
          requestId && (isEventJob(job.kind) || isHookJob(job.kind))
            ? channel.reply(requestId, Exit.succeed(true))
            : Effect.void
        )
      );
    }).pipe(Effect.asVoid);

const makeDesk = Effect.fn("Ship.desk")(function* makeDesk() {
  const mailroom = yield* Mailroom;
  const replies = yield* ShipReplies;

  const closing = yield* Deferred.make<true>();

  yield* mailroom.beforeClose(
    Deferred.succeed(closing, true).pipe(Effect.asVoid)
  );

  const invocations = retainInvocations();
  const finish = finishWith(replies);

  const unrendered = (requestId: RequestId) =>
    replies.renders
      .reply(requestId, Exit.succeed(Option.none()))
      .pipe(Effect.asVoid);

  const answerOnFailure = <A, E>(job: Job, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.asSome,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          finish(job, Exit.failCause(cause)).pipe(Effect.as(Option.none<A>()))
      )
    );

  const renderSettled = <A, E>(
    requestId: RequestId,
    effect: Effect.Effect<A, E>
  ) =>
    effect.pipe(
      Effect.asSome,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logWarning(
            `[directorate] could not render ship continuation: ${Cause.pretty(cause)}`
          ).pipe(
            Effect.andThen(unrendered(requestId)),
            Effect.as(Option.none<A>())
          )
      )
    );

  return {
    answerOnFailure,
    closing,
    finish,
    invocations,
    renderSettled,
    supersede: (job: Job) =>
      finish(
        job,
        isCommandJob(job.kind)
          ? Exit.fail(new ShipCommandRefused({ message: SESSION_DELETED }))
          : Exit.succeed(true)
      ),
    unrendered,
  };
});

export class ShipDesk extends Context.Service<
  ShipDesk,
  Effect.Success<ReturnType<typeof makeDesk>>
>()("directorate/ShipDesk") {
  static readonly layer = Layer.effect(ShipDesk, makeDesk());
}
