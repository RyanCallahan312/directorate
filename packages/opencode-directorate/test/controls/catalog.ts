// The negative controls: plan §7's six, one per Directive finding and lead, and the conformance audit's.
import { control } from "./control.ts";

export const controls = [
  control({
    edits: [
      {
        file: "src/platform/claims.ts",
        find: "        return Effect.promise(() => handover);",
        replace:
          '        return Effect.promise(() => handover).pipe(Effect.onInterrupt(() => Effect.sync(() => releaseUnsafe(key, table.holders.get(key) ?? ""))));',
      },
    ],
    guards: [
      {
        file: "test/claims.test.ts",
        title:
          "an asker that stops waiting leaves the claim with its holder: the handover is the holder's, and the next asker joins it",
      },
    ],
    id: "D1",
    mutation:
      "an asker interrupted while waiting for a handover releases the holder's claim",
    rule: "a claim is released only by its holder, after its writer has stopped (Directive 1)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "          if (!handle || handle.holder !== holder) {",
        replace:
          "          if (!handle || handle.holder !== holder || !isLive(handle)) {",
      },
      {
        file: "src/platform/mailroom.ts",
        find: "              if (kept?.holder !== token) {",
        replace: "              if (false) {",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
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
        file: "src/platform/mailroom.ts",
        find: "              if (kept?.holder !== token) {",
        replace: "              if (false) {",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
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
        find: "      if (Option.isNone(finished)) {",
        replace:
          "      if (Option.isNone(finished)) {\n        yield* claims.releaseAll(epoch);",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
        title:
          "past the close's 30-second cap the closer returns, but the old writer keeps its claim until its commit lands; the next activation becomes the writer right after",
      },
      {
        file: "test/chaos.test.ts",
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
        file: "src/platform/station.ts",
        find: "        const desk = deskOf(\n          mailroom.afterDrain,",
        replace: "        const desk = deskOf(\n          scope,",
      },
    ],
    guards: [
      {
        file: "test/chaos.test.ts",
        title:
          "closing the last activation mid commit keeps the server lease until the commit lands: another server is refused meanwhile",
      },
    ],
    id: "D4",
    mutation:
      "the lease's scope forks from the Station's own scope, which closes before the Mailroom drains",
    rule: "the server lease is given up only after every writer has stopped (Directive 4)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "                    envelope.reply.pipe(Effect.as(true)),",
        replace: "                    Effect.succeed(true),",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
        title:
          "an actor that stopped before admitting a command is rehydrated once; one that stops after admitting it fails the ask",
      },
    ],
    hangs: true,
    id: "P5",
    mutation:
      "the Pump takes a command's admission (its `sendAndAwait`) as its answer, never racing the reply `Deferred` against the actor stopping",
    rule: "an admitted command is answered from its reply, or fails WriterStopped if its actor stops first (plan §7 control 5)",
    timeoutMs: 60_000,
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "          ).pipe(Effect.andThen(missed(share, event)))",
        replace: "          )",
      },
    ],
    guards: [
      {
        file: "test/station-tap.test.ts",
        title:
          "a share that fails marks the event to reconcile, and the next event is still heard",
      },
      {
        file: "test/station-tap.test.ts",
        title:
          "a share that runs past its deadline is cancelled and marked to reconcile; the tap moves on",
      },
    ],
    id: "A2",
    mutation:
      "a share that fails or overruns is logged and dropped, never marked `missed`",
    rule: "an event a share could not take is reconciled from the host's record, never lost (audit N2)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: /let first = Option\.some\(\n {8}yield\* pull\.pipe\([\s\S]*?\n {6}\);/u,
        replace: "let first = Option.none();",
      },
    ],
    guards: [
      {
        file: "test/station-tap.test.ts",
        title:
          "the tap subscribes before it reconciles the gap: an event the host sends meanwhile is heard",
      },
    ],
    id: "A4",
    mutation:
      "the tap opens the host's subscription only on its first pull, after the gap is reconciled",
    rule: "the tap subscribes before it reconciles the gap, so nothing sent meanwhile is missed (audit N9)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "        Effect.timeoutOrElse({\n          duration: TOOL_DEADLINE,\n          orElse: () => Effect.fail(starting),\n        }),\n",
        replace: "",
      },
      {
        file: "src/platform/station.ts",
        find: "        Effect.timeoutOption(HOOK_DEADLINE),\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/station-tap.test.ts",
        title:
          "the Gate waits with deadlines: a tool is refused as still starting after 120 seconds, a hook is inert after 10",
      },
    ],
    hangs: true,
    id: "A6",
    mutation:
      "the Gate's admit and serving wait for the Station without a deadline",
    rule: "a tool waits for the Gate at most 120 s and a hook at most 10 s (audit N13)",
    timeoutMs: 60_000,
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: 'return finished(undefined, "cancelled");\n          }\n\n          const committed = yield* base.commit(sealId, staged.value);',
        replace:
          'return finished(undefined, "cancelled");\n          }\n\n          const committed = { seal: staged.value.revision?.seal ?? staged.value.seal, version: undefined };',
      },
    ],
    guards: [
      {
        file: "test/review-actor-handover.test.ts",
        title:
          "two activations sharing a state root hand a review's writer over on demand, mid-review, and back",
      },
    ],
    id: "P1",
    mutation:
      "a door job hands the actor the revision it staged without committing it, and the actor adopts it",
    rule: "Invariant W: a Review transition adopts only what its durable commit wrote (plan §7 control 1)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/logic.ts",
        find: "      if (prior && !prior.admitted) {",
        replace: "      if (false) {",
      },
    ],
    guards: [
      {
        file: "test/plugin.test.ts",
        title:
          "standalone review recovery never sends again a wake whose admission is uncertain, and records one the host's history shows",
      },
    ],
    id: "P2b",
    mutation:
      "a recovery wake whose intent was saved but whose admission was not is sent again",
    rule: "never resend after an uncertain admission: the Review's recovery wake (plan §7 control 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '              after: { watch: { reenter: true, target: "overdue" } },\n',
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/review-actor.test.ts",
        title:
          "a deadline filing that fails once is filed again on the review's next watch tick",
      },
    ],
    id: "D7",
    mutation:
      "the window's `overdue` state sets the filing owed once on entry and never re-arms",
    rule: "the deadline filing stays owed until the seal is reported (Directive 7)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "        Effect.map((free) => Stream.forever(stretch(sealId, free)))",
        replace: "        Effect.map((free) => stretch(sealId, free))",
      },
    ],
    guards: [
      {
        file: "test/review-observe-handover.test.ts",
        title:
          "a waiter spanning a handover between two activations wakes only once its run ends, and never takes the writer back",
      },
    ],
    id: "D8",
    mutation:
      "`observe` follows only the actor it found first, ending when that actor stops",
    rule: "an observer follows the review across a change of writer (Directive 8)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "          holder !== undefined || Option.isSome(local) || bound.has(sealId)",
        replace: "          Option.isSome(local) || bound.has(sealId)",
      },
    ],
    guards: [
      {
        file: "test/review-actor.test.ts",
        title:
          "retention keeps an aged review whose actor runs, here or in another activation, and removes an unclaimed one",
      },
    ],
    id: "D9",
    mutation:
      "`claimed` ignores the process-wide Claims table: only this activation's actor or bound sessions count",
    rule: "retention never removes a review with a live writer anywhere in the process (Directive 9)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: "        reconcile: outstandingDispatches(seal).length > 0,",
        replace: "        reconcile: false,",
      },
    ],
    guards: [
      {
        file: "test/review-rehydrate.test.ts",
        title:
          "a review brought up again settles a run whose ending was missed from the host's record at once, with the clock standing still",
      },
    ],
    id: "A8",
    mutation:
      "a rehydrated review with outstanding runs owes no reconcile until its 30-second watch",
    rule: "a review brought up again reconciles its outstanding runs at once (audit N8, R5)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "      Effect.map(([open, reported]) => [...open, ...reported]),",
        replace: "      Effect.map(([open]) => [...open]),",
      },
    ],
    guards: [
      {
        file: "test/review-actor.test.ts",
        title:
          "boot finishes a filing whose epilogue a stop cut short: its running children stop, and the note it is owed goes",
      },
    ],
    id: "L2",
    mutation:
      "boot adopts only open reviews, never a reported one whose filing epilogue is still owed",
    rule: "boot finishes a filing epilogue a stop cut short (Directive lead 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/logic.ts",
        find: "        .context({ sessionID })\n        .pipe(Effect.timeoutOption(HOST_READ_TIMEOUT));",
        replace:
          "        .context({ sessionID })\n        .pipe(Effect.map(Option.some));",
      },
    ],
    guards: [
      {
        file: "test/review-wake-bound.test.ts",
        title:
          "a host read that never answers during a recovery wake does not keep the writer alive past its activation's close",
      },
    ],
    id: "L4",
    mutation:
      "the recovery wake reads the Liaison's history without a bound, inside its uninterruptible region",
    rule: "every host call inside an uninterruptible region is bounded (Directive lead 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "          onSome: (clear) => clear(owner, seal.id),",
        replace: "          onSome: () => base.removeMarkerIf(owner, seal.id),",
      },
    ],
    guards: [
      {
        file: "test/binding-markers.test.ts",
        title:
          "an old review's epilogue in one activation cannot erase the newer review's marker another activation wrote",
      },
    ],
    id: "L5",
    mutation:
      "a review's epilogue removes its owner's marker itself (read, compare, remove, in its own activation) instead of through the session's Binding, which serializes every write of it process-wide",
    rule: "an old review's epilogue never erases a newer review's marker (Directive lead 5)",
  }),
  control({
    edits: [
      {
        file: "src/seal/sessions.ts",
        find: "    if ((yield* recordedSeal(sessionID)) !== sealId) {",
        replace: "    if ((yield* recordedSeal(sessionID)) === undefined) {",
      },
    ],
    guards: [
      {
        file: "test/binding.test.ts",
        title:
          "abandoning files the old review without erasing the new review's marker",
      },
    ],
    id: "L5b",
    mutation:
      "a Binding's marker clear removes whatever seal the marker names, without comparing it to the closing review's",
    rule: "an old review's epilogue never erases a newer review's marker: the compare (Directive lead 5)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "                  return commit(\n                    context,\n                    value.value.superseded\n                      ? unqueued(submittedShip, value.value.superseded)\n                      : paused(submittedShip, unconfirmed)\n                  );",
        replace:
          '                  if (!value.value.superseded) {\n                    return { context: { ...context, rulings: [], sending: true }, input: { id: inbox.id, intent: input.ship, manual: false, submitted: submittedShip, text: plan.text }, target: "submitting" };\n                  }\n\n                  return commit(context, unqueued(submittedShip, value.value.superseded));',
      },
    ],
    guards: [
      {
        file: "test/plugin.test.ts",
        title:
          "/directorate-ship does not requeue a possibly cancelled fix after a crash",
      },
      {
        file: "test/ship-handoff.property.test.ts",
        title:
          "ledger: process lost after admission, before acknowledgment; marker still queued: not re-sent (safe; needs delivery or the user)",
      },
    ],
    id: "P2a",
    mutation:
      "a restored ship whose automatic admission a prior boot left uncertain, and whose input the history does not show, submits it again",
    rule: "never resend after an uncertain admission: Ship's `admitting` (plan §7 control 2)",
  }),
  control({
    edits: [
      {
        file: "src/feature/dispatch/settlement.ts",
        find: "    seen.read.last === seen.again.last &&\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/dispatch-stands.test.ts",
        title:
          "a recovery read whose history moved on within the same millisecond leaves the run running, though the times match",
      },
    ],
    id: "P3a",
    mutation:
      "`stands` no longer requires the history's last message to be the one the recovery read saw",
    rule: "a recovery read settles a run only while it is still the session's latest word (plan §7 control 3)",
  }),
  control({
    edits: [
      {
        file: "src/platform/host-record.ts",
        find: '  if (Option.isNone(quiet)) {\n    return { session, state: RunningState.make("running") };\n  }',
        replace:
          '  if (false) {\n    return { session, state: RunningState.make("running") };\n  }',
      },
    ],
    guards: [
      {
        file: "test/dispatch-settlement.property.test.ts",
        title:
          "generated traces: every saved run changes only with evidence that belongs to it, and settles once it has that evidence",
      },
    ],
    id: "P3b",
    mutation:
      "`activity` ignores the host's answer that the session still executes and classifies it from its times alone, as before the same-millisecond fix (061461c)",
    rule: "a turn that began in the millisecond two others ended is still running (plan §7 control 3, seed 20261127)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/office.ts",
        find: "        if (Option.isNone(shown)) {\n          return;\n        }\n",
        replace:
          "        if (Option.isNone(shown)) {\n          return;\n        }\n\n        yield* terminal(sessionID, Number.MAX_SAFE_INTEGER);\n",
      },
      {
        file: "src/workflow/ship/evidence.ts",
        find: "  if (!ended.length) {\n    return;\n  }\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/ship-handoff.property.test.ts",
        title:
          "every input Ship sends follows durable intent and a delivered, successful turn",
      },
    ],
    id: "P4",
    mutation:
      "rendering the marker tells the ship its turn ended, and the history then proves the delivered input with no turn settled since it: the render alone advances the ship",
    rule: "Ship advances only on a delivered input's successful turn, never on its render alone (plan §7 control 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "                return next\n                  ? {\n                      context: { ...context, renders: rest },",
        replace:
          "                return next && !context.sending\n                  ? {\n                      context: { ...context, renders: rest },",
      },
      {
        file: "src/workflow/ship/actor.ts",
        find: '                RENDER_PLAN: ({ event }) => ({\n                  input: { entries: event.entries, requestId: event.requestId },\n                  target: "checking",\n                }),',
        replace:
          '                RENDER_PLAN: ({ context, event }) =>\n                  context.sending\n                    ? { context: { ...context, renders: [...context.renders, event] } }\n                    : {\n                        input: { entries: event.entries, requestId: event.requestId },\n                        target: "checking",\n                      },',
      },
    ],
    guards: [
      {
        file: "test/ship-actor.test.ts",
        title:
          "a render the host requests from inside an automatic admission is answered while the submission is still in flight",
      },
    ],
    hangs: true,
    id: "P6",
    mutation:
      "the `context` region holds every RENDER_PLAN while `progress` is submitting, as if renders queued behind the submission",
    rule: "a render is answered while the submission that triggered it is in flight: `context` is a parallel region (plan §7 control 6)",
    timeoutMs: 60_000,
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/logic.ts",
        find: "    drop: (sessionID: SessionId) =>\n      guarded(\n        sessionID,\n        storage.settle(sessionID).pipe(Effect.andThen(storage.drop(sessionID)))\n      ),",
        replace:
          "    drop: (sessionID: SessionId) =>\n      storage.settle(sessionID).pipe(Effect.andThen(storage.drop(sessionID))),",
      },
    ],
    guards: [
      {
        file: "test/ship-actor.test.ts",
        title:
          "a render whose write is held while the session is deleted never brings the deleted ship back",
      },
    ],
    id: "D10",
    mutation:
      "a ship's deletion removes its record without the session's write permit",
    rule: "a deletion takes the session's write permit, so a render in flight lands first or not at all (Directive 10)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "    RECONCILE: ({ context }) => ({\n      context: { ...context, due: { reconcile: true } },\n    }),\n",
        replace: "",
      },
      {
        file: "src/workflow/ship/actor.ts",
        find: '              initial: "absent",\n              states: {\n                absent: {},',
        replace:
          '              on: {\n                RECONCILE: ({ context }) => ({\n                  context: { ...context, due: { reconcile: true } },\n                }),\n              },\n              initial: "absent",\n              states: {\n                absent: {},',
      },
    ],
    guards: [
      {
        file: "test/ship-actor.test.ts",
        title:
          "a gap in the host's event stream while a watch job is in flight is reconciled once, as soon as that job ends",
      },
    ],
    id: "D11",
    mutation:
      "Ship hears RECONCILE only while `progress` rests: one told while a job runs is dropped",
    rule: "a gap told to a busy ship stays due and is reconciled as soon as the job ends (Directive 11)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/logic.ts",
        find: "      desk.attach(input.sessionID, input.seal, input.write.id).pipe(\n",
        replace:
          "      desk.attach(input.sessionID, input.seal, input.write.id).pipe(\n        Effect.uninterruptible,\n",
      },
    ],
    guards: [
      {
        file: "test/ship-bounds.test.ts",
        title:
          "an attach whose review never answers does not hold the actor's close; the restored ship asks the review again, and the seal joins the chain",
      },
    ],
    id: "A7",
    mutation:
      "Ship's attach asks the review to stamp its seal inside an uninterruptible region",
    rule: "Ship asks the Review interruptibly, outside its uninterruptible write (audit N5)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/logic.ts",
        find: "                  : Effect.succeedSome<ShipId | undefined>(found.ship);",
        replace:
          "                  : Effect.fail(new StampUnanswered({ message: causeMessage(cause) }));",
      },
    ],
    guards: [
      {
        file: "test/ship-bounds.test.ts",
        title:
          "an attach whose review stamped but did not answer within its deadline is decided from the review's record: the seal joins the chain",
      },
    ],
    id: "A7b",
    mutation:
      "a repair the review does not answer never takes the stamp its record shows: a stamped attach stays undecided",
    rule: "a seal stamped for a ship whose chain append never landed is decided from the review's record when the review does not answer (audit N10)",
  }),
  control({
    edits: [
      {
        file: "src/feature/settings/configure.ts",
        find: "      gate.admit().pipe(\n        Effect.mapError((e) => reject(e, STANDBY)),",
        replace:
          "      Effect.void.pipe(\n        Effect.mapError((e) => reject(e, STANDBY)),",
      },
    ],
    guards: [
      {
        file: "test/settings-standby.test.ts",
        title:
          "a standby server's settings RPC refuses to read or write, naming the lease holder, and leaves the file untouched",
      },
    ],
    id: "D5",
    mutation: "the settings RPC runs its methods without passing the Gate",
    rule: "a standby server's settings RPC is refused: one server writes the shared settings (Directive 5)",
  }),
  control({
    edits: [
      {
        file: "src/feature/settings/store.ts",
        find: '  const saving = yield* processLock("settings");',
        replace: "  const saving = yield* keyedLock;",
      },
      {
        file: "src/feature/settings/store.ts",
        find: 'import { Git, processLock } from "../../platform/platform.ts";',
        replace:
          'import { Git, keyedLock, processLock } from "../../platform/platform.ts";',
      },
    ],
    guards: [
      {
        file: "test/settings-store.test.ts",
        title:
          "two activations saving one settings file from the same read take turns: one saves, the other is refused",
      },
    ],
    id: "D6",
    mutation:
      "the settings save permit is a per-activation keyed lock, not the process-wide one",
    rule: "saves to one settings file take turns process-wide (Directive 6)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/binding.ts",
        find: "      requestId === undefined\n        ? Effect.void\n        : Deferred.isDone(latch(requestId)).pipe(",
        replace:
          "      true\n        ? Effect.void\n        : Deferred.isDone(latch(requestId)).pipe(",
      },
      {
        file: "src/workflow/review/binding.ts",
        find: "    input.requestId === undefined ? undefined : desk.latch(input.requestId);",
        replace: "    undefined;",
      },
    ],
    guards: [
      {
        file: "test/binding.test.ts",
        title:
          "a start whose caller cancels it before the new review commits changes nothing: the prior review stays, unfiled",
      },
    ],
    id: "L1",
    mutation: "a Binding's steps never check the START's cancellation latch",
    rule: "a start cancelled before its new review commits changes nothing (Directive lead 1)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/binding.ts",
        find: "      return yield* opening(input).pipe(\n        Effect.catch((error) => committedAnyway(input, began, error))\n      );",
        replace: "      return yield* opening(input);",
      },
    ],
    guards: [
      {
        file: "test/binding.test.ts",
        title:
          "a takeover that fails after it committed still finishes: the review it replaces is filed and the marker moves",
      },
    ],
    id: "L3",
    mutation:
      "`openOrTake` treats every failure as uncommitted, deleting the pending-binding intent even after the new review committed",
    rule: "a change that committed keeps its intent and goes on (Directive lead 3)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/binding.ts",
        find: "    if (intent.location !== undefined) {\n      return intent.location === locationKey(host.location);\n    }",
        replace:
          "    if (intent.location !== undefined) {\n      return true;\n    }",
      },
    ],
    guards: [
      {
        file: "test/binding.test.ts",
        title:
          "boot repairs only its own Location's pending-binding intents: another Location's stays for its own activation",
      },
    ],
    id: "A3",
    mutation:
      "boot takes every pending-binding intent that names a Location as its own",
    rule: "boot repairs only its own Location's binding intents (audit N3)",
  }),
  control({
    edits: [
      {
        file: "src/feature/dispatch/events.ts",
        find: "    Effect.timeoutOption(HOOK_DEADLINE),\n    Effect.orElseSucceed(() => Option.none<A>())",
        replace:
          '    Effect.timeoutOption("120 seconds"),\n    Effect.orElseSucceed(() => Option.none<A>())',
      },
    ],
    guards: [
      {
        file: "test/dispatch-hook-deadline.test.ts",
        title:
          "a launch hook returns within 10 seconds while the review is busy, and the launch and its child are still recorded",
      },
    ],
    id: "A1",
    mutation:
      "a hook waits for its review write up to a tool's 120-second deadline",
    rule: "a host hook waits at most 10 s for a review write (audit N1)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "                      Duration.toMillis(channel.deadline) - (now - started)",
        replace: "                      Duration.toMillis(CLOSE_DEADLINE)",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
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
        file: "src/workflow/ship/office.ts",
        find: "          return yield* new ShipEventUnheard({ session: sessionID });",
        replace: "          return;",
      },
    ],
    guards: [
      {
        file: "test/tap-shares.test.ts",
        title:
          "a host event whose ship cannot be brought up within the hook deadline fails the ship loop's share, and that ship reconciles from the host's record once it can: the event is not lost",
      },
    ],
    id: "I1",
    mutation:
      "a host event no Ship actor admitted within the hook deadline is reported done: the ship loop's share drops it",
    rule: "a share is done only once its event is on its way to its aggregate; otherwise it fails and `missed` reconciles that aggregate (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "            Option.match(served(key), {\n              onNone: () => Effect.succeed(false),",
        replace:
          "            Option.match(served(key), {\n              onNone: () => liveFor(key, nextId()).pipe(Effect.flatMap((actor) => sendAndAwait(actor, event)), Effect.as(true), Effect.orElseSucceed(() => false)),",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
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
        file: "src/platform/mailroom.ts",
        find: "              Effect.andThen(claims.announce(claim)),\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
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
        file: "src/workflow/review/lifecycle.ts",
        find: "        seal.ship === undefined\n          ? { out: shipID, seal: shipped(seal, shipID) }",
        replace:
          "        true\n          ? { out: shipID, seal: shipped(seal, shipID) }",
      },
    ],
    guards: [
      {
        file: "test/ship-bounds.test.ts",
        title:
          "an attach whose seal names another ship pauses the restored ship with why, and leaves the seal as it is",
      },
    ],
    id: "I4",
    mutation:
      "the review's ship stamp overwrites the ship a seal already names",
    rule: "the ship stamp is idempotent: a seal that names a ship keeps it (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/logic.ts",
        find: "        : stamped(seal, ship).pipe(Effect.map(Option.some<ShipId | undefined>))",
        replace:
          '        : Effect.fail(new StampUnanswered({ message: "read the record" }))',
      },
    ],
    guards: [
      {
        file: "test/ship-bounds.test.ts",
        title:
          "a stamp that lands after its attach gave up is ordered before the repair's own ask: the seal joins the chain, and the ship is never left beside a review that names it",
      },
    ],
    id: "I4b",
    mutation:
      "an attach's repair decides from a read of the review's record instead of asking the review, so a stamp still on its way is not seen",
    rule: "an attach is decided by the review, ordered after any stamp still on its way: a late stamp never strands the ship (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "export const armedBureauLayer = layerOf(true);",
        replace: "export const armedBureauLayer = layerOf(false);",
      },
    ],
    guards: [
      {
        file: "test/review-actor.test.ts",
        title:
          "the activation's bureau is armed as it is built: a review it brings up does its unattended work with no arm call",
      },
    ],
    id: "I5",
    mutation:
      "the activation's bureau comes up unarmed, waiting for an `arm` nothing sends",
    rule: "the activation's bureau is armed as it is built, before any review can come up (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "    return (seal: Seal) =>\n      seal.host === host.location.directory ||",
        replace: "    return (seal: Seal) =>\n      true ||",
      },
    ],
    guards: [
      {
        file: "test/home-adoption.test.ts",
        title:
          "a review opened in Location A is not adopted or woken by Location B, at boot or after a gap in its events, and is served by B on a direct tool call",
      },
    ],
    id: "I6",
    mutation:
      "every review is home: boot and a gap adopt another Location's reviews",
    rule: "boot and the gap adopt only this Location's reviews (plan R2, R3; integration lane)",
  }),
];
