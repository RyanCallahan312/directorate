import { control } from "../control.ts";

export const mailroom = [
  control({
    edits: [
      {
        file: "src/platform/mailroom/keyed-actor-family.ts",
        find: "if (!handle || handle.holder !== holder) {",
        replace:
          'if (!handle || handle.holder !== holder || !Option.exists(handle.pump, (pump) => pump.getSnapshot().matches("live"))) {',
      },
      {
        file: "src/platform/pump/runtime.ts",
        find: "if (kept?.holder !== token) {",
        replace: "if (false) {",
      },
    ],
    guards: [
      {
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "a handover asked while the holder is still hydrating waits for it: one live actor, and the holder's own command is answered or fails cleanly",
      },
    ],
    id: "D2",
    mutation:
      "a step-down asked while the holder hydrates releases its claim at once, and the hydration goes live without checking it still holds the claim",
    rule: "one live writer per key: a handover waits for the holder's hydration (Directive 2)",
  }),
  control({
    edits: [
      {
        file: "src/platform/pump/runtime.ts",
        find: "if (kept?.holder !== token) {",
        replace: "if (false) {",
      },
    ],
    guards: [
      {
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "a hydration whose claim another holder took meanwhile registers no actor: its command fails cleanly, and the key stays with that holder",
      },
    ],
    id: "D2b",
    mutation: "a hydration goes live without checking it still holds the claim",
    note: "Kept as defense in depth, with the check it guards. Within one module copy no path takes a claim from a hydrating holder: `Claims.release` drops a claim only for the token that holds it (the Pump's own stop, after its actor's scope closed, or a step-down for a holder with no Pump), `releaseAll` runs only once the activation drained, and a step-down now waits for the hydration (D2). The claims table is shared on `globalThis` by every activation and module copy in the process, so a copy that changes it some other way is outside what one copy can rule out; the guard takes the claim through the `Claims` API under a held hydration.",
    rule: "one live writer per key: a hydration whose claim went goes no further (Directive 2)",
  }),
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
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "past the close's 30-second cap the closer returns, but the old writer keeps its claim until its commit lands; the next activation becomes the writer right after",
      },
      {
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
        file: "src/platform/pump/delivery.ts",
        find: "envelope.reply.pipe(Effect.as(true)),",
        replace: "Effect.succeed(true),",
      },
    ],
    guards: [
      {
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
  control({
    edits: [
      {
        file: "src/platform/mailroom/command-paths.ts",
        find: "Duration.toMillis(channel.deadline) - elapsed",
        replace: "Duration.toMillis(Duration.seconds(30))",
      },
    ],
    guards: [
      {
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
  control({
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
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "direct reaches the served actor at once, past the job in flight, and never hydrates, claims, or queues; after a handover the old activation reaches no one",
      },
    ],
    id: "I2",
    mutation:
      "`office.direct` to a key no actor serves here claims and hydrates one for it",
    rule: "a direct send reaches only the actor served here: it never hydrates or claims (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/platform/pump/release.ts",
        find: "Effect.andThen(announce),",
        replace: "Effect.andThen(Effect.asVoid(Effect.succeed(announce))),",
      },
    ],
    guards: [
      {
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
        file: "src/platform/mailroom.ts",
        find: "postedWork.awaitCallbacks.pipe(",
        replace: "Effect.void.pipe(",
      },
    ],
    guards: [
      {
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "closing waits for every posted command to be heard before the root goes: an owner still recording what a refused post carried finishes recording it",
      },
    ],
    id: "Q6",
    mutation:
      "closing shuts the activation's root scope as soon as its Pumps have stopped, without waiting for posted commands to be heard",
    rule: "a posted command is heard (answered, failed, or owed) before its activation's root scope closes (acceptance audit defect 6)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom/deadlines.ts",
        find: "export const FLUSH_DEADLINE = Duration.seconds(10);",
        replace: "export const FLUSH_DEADLINE = Duration.seconds(30);",
      },
    ],
    guards: [
      {
        file: "test/inmemory-runtime/mailroom.ts",
        title:
          "an actor told it is being stopped gets FLUSH_DEADLINE (10 seconds) to finish what it queued: one still flushing is stopped at 10 seconds, not before; one that finishes sooner is stopped at once",
      },
    ],
    id: "V3",
    mutation: "an actor told it is being stopped gets 30 seconds to flush",
    rule: "an actor told it is being stopped gets 10 seconds to finish what it queued, and is stopped at once when it finishes sooner (docs truth pass)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom/deadlines.ts",
        find: "export const CLOSE_DEADLINE = Duration.seconds(30);",
        replace: "export const CLOSE_DEADLINE = Duration.seconds(60);",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-landed.test.ts",
        title:
          "a plugin-storage write the host holds keeps the ship's claim and the server lease past the job's deadline and the close's cap, and both go once it lands",
      },
    ],
    id: "W4",
    mutation: "closing an activation waits 60 seconds at most",
    rule: "a test that claims the close's 30-second cap asserts it to the second (acceptance audit 2, weak test 2)",
  }),
  control({
    edits: [
      {
        file: "src/platform/hook-deadline.ts",
        find: "export const HOOK_DEADLINE = Duration.seconds(10);",
        replace: "export const HOOK_DEADLINE = Duration.seconds(20);",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/tap-shares.test.ts",
        title:
          "a host event whose ship cannot be brought up within the hook deadline fails the ship loop's share, and that ship reconciles from the host's record once it can: the event is not lost",
      },
    ],
    id: "W5",
    mutation: "a hook's deadline is 20 seconds",
    rule: "a test that claims the hook deadline asserts it to the second (acceptance audit 2, weak test 2)",
  }),
];
