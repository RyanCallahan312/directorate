import { Context, Effect, Layer, Predicate, Schema } from "effect";

const isNoSuchProcess = Schema.is(Schema.Literal("ESRCH"));

const isDefiniteProcessDisappearance = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && isNoSuchProcess(cause.code);

const make = () => ({
  isAlive: (pid: number) =>
    Effect.try(() => process.kill(pid, 0)).pipe(
      Effect.match({
        onFailure: ({ cause }) => !isDefiniteProcessDisappearance(cause),
        onSuccess: () => true,
      })
    ),
  pid: process.pid,
});

export class ProcessIdentity extends Context.Service<
  ProcessIdentity,
  ReturnType<typeof make>
>()("directorate/ProcessIdentity") {}

export const nodeProcessIdentity = Layer.sync(ProcessIdentity, make);
