import { control, regression } from "../control.ts";

export const mailroom = [
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "if (Option.isNone(finished)) {",
        replace:
          "if (Option.isNone(finished)) {\n      yield* claims.releaseAll(epoch);",
      },
    ],
    guards: [
      {
        failure: "the old writer keeps its claim past the cap",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "past the close's 30-second cap the closer returns, but the old writer keeps its claim until its commit lands; the next activation becomes the writer right after",
      },
      {
        failure: "the old writer keeps the review past the cap",
        file: "test/plugin-core/chaos.test.ts",
        title:
          "past the close's 30-second cap a replacement activation cannot become the review's writer until the old commit lands, and does right after",
      },
    ],
    id: "D3",
    mutation:
      "past the close's 30-second cap, the closer releases every claim of its activation",
    rule: "the close cap bounds the closer's wait, never the writer's claim (Directive 3)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "if (Option.isNone(finished)) {",
        replace:
          "if (Option.isNone(finished)) {\n      yield* Scope.close(afterDrain, Exit.void);",
      },
    ],
    guards: [
      {
        failure: "and what outlives it is still held",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "past the close's 30-second cap the closer returns, but the old writer keeps its claim until its commit lands; the next activation becomes the writer right after",
      },
    ],
    id: "D3b",
    mutation:
      "past the close's 30-second cap, the closer closes afterDrain before the in-flight writer finishes",
    rule: "afterDrain stays open until every draining writer commits and stops (Directive 3)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom/pump/delivery.ts",
        find: "envelope.reply.pipe(Effect.as(true)),",
        replace: "Effect.succeed(true),",
      },
    ],
    guards: [
      {
        failure:
          "the ask ended when its actor stopped, though it never answered",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "an actor that stopped before admitting a command is rehydrated once; one that stops after admitting it fails the ask",
      },
    ],
    id: "P5",
    mutation:
      "the Pump takes a command's admission (its `sendAndAwait`) as its answer, never racing the reply `Deferred` against the actor stopping",
    rule: "an admitted command is answered from its reply, or fails WriterStopped if its actor stops first (plan §7 control 5)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/mailroom/command-paths.ts",
        find: "Duration.toMillis(channel.deadline) - elapsed",
        replace: "Duration.toMillis(Duration.seconds(30))",
      },
    ],
    guards: [
      {
        failure: "the caller has its answer at its deadline",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "an answered command whose actor stays busy after it returns to its caller at its deadline, not after the actor is idle",
      },
    ],
    id: "A5",
    mutation:
      "after its answer, an ask waits up to 30 s more for the actor to be idle, whatever is left of its deadline",
    rule: "an ask never runs past its deadline (audit N12)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/mailroom/keyed-actor-family.ts",
        find: "...local,",
        replace:
          "...local,\n        direct: (key: K, event: EventFromLogic<TLogic>) => local.direct(key, event).pipe(Effect.flatMap((delivered) => delivered ? Effect.succeed(true) : paths.tell(key, event).pipe(Effect.as(true), Effect.orElseSucceed(() => false)))),",
      },
    ],
    guards: [
      {
        failure: "direct reaches no one when nothing runs the key",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "direct reaches the served actor at once, past the job in flight, and never hydrates, claims, or queues; after release the old activation reaches no one",
      },
    ],
    id: "I2",
    mutation:
      "`office.direct` to a key no actor serves here claims and hydrates one for it",
    rule: "a direct send reaches only the actor served here: it never hydrates or claims (integration lane)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/mailroom/pump/runtime.ts",
        find: "released ? bulletin.announce(claim) : Effect.void",
        replace:
          "released ? Effect.asVoid(Effect.succeed(bulletin.announce(claim))) : Effect.void",
      },
    ],
    guards: [
      {
        failure: "the review's stop, claim free",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "a Pump announces its stop on the key's bulletin once the claim is released, for every family",
      },
    ],
    id: "I3",
    mutation:
      "a Pump's stop releases its claim without announcing it on the key's bulletin",
    rule: "a released claim is announced, so observers in any activation follow the aggregate at once (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom/pump/runtime.ts",
        find: `claims
            .release(claim, epoch)
            .pipe(
              Effect.flatMap((released) =>
                released ? bulletin.announce(claim) : Effect.void
              )
            )`,
        replace: `bulletin
            .announce(claim)
            .pipe(Effect.andThen(claims.release(claim, epoch)), Effect.asVoid)`,
      },
    ],
    guards: [
      {
        failure:
          "the review claim was already free when its stop was announced",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "a Pump announces its stop on the key's bulletin once the claim is released, for every family",
      },
    ],
    id: "I3b",
    mutation:
      "a Pump announces its stop on the key's bulletin before releasing its claim",
    rule: "a Pump releases its claim before announcing the stop on the bulletin, so woken observers see the claim free",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "postedWork.awaitCallbacks.pipe(",
        replace: "Effect.void.pipe(",
      },
    ],
    guards: [
      {
        failure: "the owner finished recording the post before the root closed",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "closing waits for every posted command to be heard before the root goes: an owner still recording what a refused post carried finishes recording it",
      },
    ],
    id: "Q6",
    mutation:
      "closing shuts the activation's root scope as soon as its Pumps have stopped, without waiting for posted commands to be heard",
    rule: "a posted command's outcome callback finishes before its activation's root scope closes (acceptance audit defect 6)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: `const finished = yield* Fiber.join(finishing).pipe(
          Effect.timeoutOption(CLOSE_DEADLINE)
        );`,
        replace: `const finished = yield* Fiber.join(finishing).pipe(
          Effect.timeoutOption("29 seconds")
        );`,
      },
    ],
    guards: [
      {
        failure: "close still joined at 29,999 ms",
        file: "test/inmemory-runtime/mailroom-schedules.property.ts",
        title:
          "Mailroom schedules preserve FIFO, one writer and the close join cap",
      },
      {
        failure: "close stays pending until the 30-second cap",
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "past the close's 30-second cap the closer returns, but the old writer keeps its claim until its commit lands; the next activation becomes the writer right after",
      },
    ],
    id: "W4",
    mutation: "closing an activation returns after 29 seconds instead of 30",
    rule: "closing an activation returns at its 30-second cap while a held write drains (acceptance audit 2, weak test 2)",
  }),
];
