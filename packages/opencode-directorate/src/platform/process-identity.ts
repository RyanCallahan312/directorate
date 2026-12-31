import { hostname } from "node:os";

import { Context, Effect, Layer, Predicate, Schema } from "effect";

const isNoSuchProcess = Schema.is(Schema.Literal("ESRCH"));

const isDefiniteProcessDisappearance = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && isNoSuchProcess(cause.code);

class ProcessProbeFailed extends Schema.TaggedError<
  ProcessProbeFailed,
  { readonly brand: unique symbol }
>()("ProcessProbeFailed", { cause: Schema.Defect() }) {}

const make = () => ({
  host: hostname(),
  isAlive: (pid: number) =>
    Effect.try({
      catch: (cause) => new ProcessProbeFailed({ cause }),
      try: () => process.kill(pid, 0),
    }).pipe(
      Effect.match({
        onFailure: ({ cause }) => !isDefiniteProcessDisappearance(cause),
        onSuccess: () => true,
      })
    ),
  pid: process.pid,
  // Why: Stable across activations in this OpenCode server, including plugin reloads.
  startedAt: Math.trunc(performance.timeOrigin),
});

export class ProcessIdentity extends Context.Service<
  ProcessIdentity,
  ReturnType<typeof make>
>()("directorate/ProcessIdentity") {}

export const nodeProcessIdentity = Layer.sync(ProcessIdentity, make);
