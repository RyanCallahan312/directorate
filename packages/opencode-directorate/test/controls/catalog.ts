// The negative controls: plan §7's six, one per Directive finding and lead, the conformance audit's, the integration
// lane's, the final audit's, and the docs truth pass's.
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
    id: "P5",
    mutation:
      "the Pump takes a command's admission (its `sendAndAwait`) as its answer, never racing the reply `Deferred` against the actor stopping",
    rule: "an admitted command is answered from its reply, or fails WriterStopped if its actor stops first (plan §7 control 5)",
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
        find: '        beforeHookDeadline("the activation\'s lease"),\n',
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
    id: "A6",
    mutation:
      "the Gate's admit and serving wait for the Station without a deadline",
    rule: "a tool waits for the Gate at most 120 s and a hook at most 10 s (audit N13)",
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
        file: "test/plugin-review-recovery.test.ts",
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
        find: '    : ({ target: "#observer.locating" } as const);',
        replace: '    : ({ target: "#observer.ended" } as const);',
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
      "the observer machine ends its observation when the writer it follows stops, instead of locating the review's next writer",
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
        find: "        reconcile: input.owed || outstandingDispatches(seal).length > 0,",
        replace: "        reconcile: input.owed,",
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
        file: "test/plugin-ship-reload.test.ts",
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
    id: "P6",
    mutation:
      "the `context` region holds every RENDER_PLAN while `progress` is submitting, as if renders queued behind the submission",
    rule: "a render is answered while the submission that triggered it is in flight: `context` is a parallel region (plan §7 control 6)",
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
        find: '    Effect.asSome,\n    beforeHookDeadline("the review"),\n    Effect.orElseSucceed(() => Option.none<A>())',
        replace:
          '    Effect.timeoutOption("11 seconds"),\n    Effect.orElseSucceed(() => Option.none<A>())',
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
      "a hook waits for its review write 11 seconds, a second past its deadline",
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
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "      if (sealId === undefined) {\n        return hinted;\n      }",
        replace:
          "      if (sealId === undefined) {\n        if (hinted !== undefined) {\n          yield* adopt(hinted).pipe(Effect.ignore);\n        }\n\n        return hinted;\n      }",
      },
    ],
    guards: [
      {
        file: "test/dispatch-origin.test.ts",
        title:
          "a subagent result returned while another activation holds its review, busy, comes back within 10 seconds: that activation keeps the writer, and the result settles the launch once the review is free",
      },
    ],
    id: "F1",
    mutation:
      "`takeOrigin` brings the review a launch hint names up here (claiming it, and asking its holder to hand it over) before answering the hook",
    rule: "a hook's origin lookup never brings a review up or claims it, and the hook returns within 10 s while another activation keeps the writer (final audit defect 1; plan §2.3, R6)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: '    const opened = yield* mailroom.opened.pipe(\n      Effect.timeoutOrElse({\n        duration: CLOSE_DEADLINE,\n        orElse: () => Effect.fail(stillStandingDown),\n      })\n    );\n\n    if (!opened) {\n      return yield* new MailroomClosed({ key: "the Directorate" });\n    }\n',
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/station-tap.test.ts",
        title:
          "a lease taken again while the last stand-down still drains boots only once the activation takes commands again, and a boot it refused is retried",
      },
    ],
    id: "F2",
    mutation:
      "the boot scan runs as soon as the lease is granted, while the activation still stands down",
    rule: "the boot runs only once the activation takes commands again (final audit defect 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: '              Effect.catchTag("MailroomClosed", () => Effect.succeed(true)),',
        replace:
          '              Effect.catchTag("MailroomClosed", () => Effect.succeed(false)),',
      },
    ],
    guards: [
      {
        file: "test/review-boot.test.ts",
        title:
          "a boot whose adoptions the standing-down activation refused fails, and adopts once the activation takes commands again",
      },
    ],
    id: "F2b",
    mutation:
      "an adoption the activation refused is swallowed: the boot reports ready having adopted nothing",
    rule: "a boot whose adoptions were refused fails, and the Station runs it again (final audit defect 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/actor.ts",
        find: "    ...context.inbox,\n  ].flatMap((job) =>",
        replace: "  ].flatMap((job) =>",
      },
    ],
    guards: [
      {
        file: "test/ship-handover.test.ts",
        title:
          "a reload while a ship's job still reads and another event waits in its inbox hands both to the next activation's ship, which records them",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with ENQUEUED (a subagent's notice queued) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with IDLE (background subagents seen) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with MOVED (the session moved elsewhere) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with SETTLED (its queued input cancelled) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with TERMINAL (its turn failed) still queued hands it to its successor, which ends as if it had been applied",
      },
      {
        file: "test/ship-yield.test.ts",
        title:
          "a ship stopped with DELETED (the session deleted) still queued hands it to its successor, which ends as if it had been applied",
      },
    ],
    id: "F3a",
    mutation:
      "a ship being stopped hands its next writer only the job it was still reading for, dropping what its inbox held",
    rule: "a stopping ship hands every event its inbox admitted and never took up to the ship's next writer (final audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/feature/dispatch/events.ts",
        find: "              : (undelivered(cause) ? owe : Effect.void).pipe(",
        replace: "              : Effect.void.pipe(",
      },
    ],
    guards: [
      {
        file: "test/tap-shares.test.ts",
        title:
          "a review write the tap stopped waiting for that never reached its review owes its event: the tap applies it again before the next one",
      },
    ],
    id: "F3b",
    mutation:
      "a tap write that never reached its review (the activation closed first) is only logged: its event is not owed, so no tap applies it again",
    rule: "a share is done only once its event is committed, or on its way and recoverable: an undelivered review write owes its event to its Location's next tap (final audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "  const told = (sealId: SealId) =>\n    mailroom.detach(\n",
        replace: "  const told = (sealId: SealId) =>\n    Effect.asVoid(\n",
      },
    ],
    guards: [
      {
        file: "test/review-boot.test.ts",
        title:
          "the gap marks every home review without waiting for one another activation holds and never hands over: that one is owed, and keeps its writer",
      },
    ],
    id: "F4",
    mutation:
      "the gap's `RECONCILE` to a review not running here waits for it to come up (a tell on the caller's fiber), instead of on the activation's own",
    rule: "the gap never waits for a review to come up, so it ends within the share deadline (final audit defect 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/office.ts",
        find: "          yield* Effect.addFinalizer(() => desk.landed(sessionID));\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/ship-landed.test.ts",
        title:
          "a plugin-storage write the host holds keeps the ship's claim and the server lease past the job's deadline and the close's cap, and both go once it lands",
      },
    ],
    id: "F5",
    mutation:
      "a ship's actor scope closes without joining the plugin-storage writes it started: the Pump releases the claim, and the activation the lease, while one is still on its way",
    rule: "Invariant W: a ship's claim and the server lease go only once every storage write it started has landed (final audit defect 5)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/binding.ts",
        find: "      if (!intent) {\n        const stale = yield* rehint(input.session).pipe(",
        replace:
          "      if (!intent) {\n        return nothing;\n        const stale = yield* rehint(input.session).pipe(",
      },
    ],
    guards: [
      {
        file: "test/binding-markers.test.ts",
        title:
          "a session's Binding coming up with no change pending rebuilds the session's hint from its marker, and clears a marker left on a reported review",
      },
    ],
    id: "B1",
    mutation:
      "a Binding's `recovering` with no intent pending returns at once: no hint is rebuilt, and a marker left on a reported review stays",
    rule: "a Binding with nothing pending rebuilds its session's hint and clears a stale marker (plan, Binding `recovering`; final audit ii-2)",
  }),
  control({
    edits: [
      {
        file: "src/platform/claims.ts",
        find: "        if (table.seals.get(session) === seal) {\n          table.seals.delete(session);",
        replace: "        if (true) {\n          table.seals.delete(session);",
      },
    ],
    guards: [
      {
        file: "test/claims.test.ts",
        title:
          "a seal hint is dropped only by the binding that names it: a newer review's hint on the session stays",
      },
    ],
    id: "H1",
    mutation:
      "`dropSealHint` drops the session's hint whatever seal it names, without comparing",
    rule: "an old review's close never drops the hint a newer review put on the session (final audit v-4)",
  }),
  control({
    edits: [
      {
        file: "src/seal/sessions.ts",
        find: / {8}yield\* read\(`the marker of \$\{sessionID\}`, recordedSeal\(sessionID\)\)\n/u,
        replace: "        yield* recordedSeal(sessionID)\n",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "the subagent hooks return within 10 seconds when the host never answers: the launch goes as sent, and its result is left to the review's reconciliation",
      },
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a session outside The Directorate keeps the host's rules when the host and the disk never answer: its request is untouched, and a launch past the deadline is the host's to decide",
      },
    ],
    id: "H2",
    mutation:
      "a hook's lookup of the session's review reads the session's marker from the host with no bound",
    rule: "no Directorate hook waits on the host past its 10-second deadline: a host read on a hook path is bounded, and the hook takes its safe outcome when it is cut short (plan §2.3 step 3, R6)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/office.ts",
        find: /\n {8}\.pipe\(beforeHookDeadline\(`the ship of \$\{sessionID\}`\)\);\n/u,
        replace: ";\n",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "the ship loop's context and idle hooks return within 10 seconds when plugin storage never answers",
      },
    ],
    id: "H2b",
    mutation:
      "the ship loop's context and idle hooks read the session's ship from plugin storage with no bound",
    rule: "no Directorate hook waits on the host past its 10-second deadline: the ship loop's hooks read plugin storage within it (plan §2.3 step 3)",
  }),
  control({
    edits: [
      {
        file: "src/feature/agents/access.ts",
        find: /^ {6}beforeHookDeadline\(`the record of \$\{sessionID\}`\),\n/mu,
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "permission.evaluate returns within 10 seconds when the host never answers, refusing a caller it could not name",
      },
    ],
    id: "H2c",
    mutation:
      "permission.evaluate reads the session's record (for a request that names no agent) with no bound",
    rule: "permission.evaluate answers within 10 seconds, and fails closed (refuses) a caller whose record the host did not hand over in time (plan R6)",
  }),
  control({
    edits: [
      {
        file: "src/seal/sessions.ts",
        find: "    return yield* lookup<HookDeadlinePassed, never>(sessionID, (waited, wait) =>\n      wait.pipe(beforeHookDeadline(waited))\n    );",
        replace:
          "    return yield* lookup<HookDeadlinePassed, unknown>(\n      sessionID,\n      (waited, wait) => wait.pipe(beforeHookDeadline(waited)),\n      store\n        .list()\n        .pipe(\n          Effect.map((seals) =>\n            seals.find(\n              (s) =>\n                !s.reportedAt &&\n                s.children.some((ch) => ch.session === sessionID)\n            )\n          )\n        )\n    );",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a dispatched session whose Liaison was taken over finds its review on a hook path by its hint, without a scan, even after a restart",
      },
    ],
    id: "H3",
    mutation:
      "a hook's lookup of a dispatched session's review falls back to scanning the store when no hint names it",
    rule: "no hook scans the store: a dispatched session a takeover left behind is found by its session hint (plan R6, lockless O(1) reads)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "          ([session, sealId]) => claims.rehintSeal(session, sealId),\n",
        replace: "          () => Effect.void,\n",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a dispatched session whose Liaison was taken over finds its review on a hook path by its hint, without a scan, even after a restart",
      },
    ],
    id: "H4",
    mutation:
      "boot adoption does not rebuild the session hints of an open home review's dispatched sessions after a restart",
    rule: "after a restart a hook still finds a dispatched session's review by its hint, which boot adoption rebuilds (plan R6)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '                REFRESH: ({ context, event }) => ({\n                  context: admitRefresh(\n                    context,\n                    RefreshRequestSchema.make({\n                      call: event.call,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "refreshing",',
        replace:
          '                REFRESH: ({ context, event }) => ({\n                  context: admitRefresh(\n                    context,\n                    RefreshRequestSchema.make({\n                      call: event.call,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "transacting",',
      },
    ],
    guards: [
      {
        file: "test/review-filing.test.ts",
        title:
          "directorate_refresh runs in the review's `refreshing` state and re-pins the moved target once",
      },
    ],
    id: "N4",
    mutation:
      "an open review takes directorate_refresh into the generic door state `transacting` instead of its own `refreshing`",
    rule: "a refresh runs in the review's own `refreshing` state, with its own invoke (conformance audit N4; plan decision 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '                REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    ReportRequestSchema.make({\n                      call: event.call,\n                      prose: event.prose,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "filing",',
        replace:
          '                REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    ReportRequestSchema.make({\n                      call: event.call,\n                      prose: event.prose,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "transacting",',
      },
    ],
    guards: [
      {
        file: "test/review-filing.test.ts",
        title:
          "directorate_report and an unattended filing are each taken straight into the review's `filing` state, never run as a generic door job",
      },
    ],
    id: "N4b",
    mutation:
      "an open review takes REPORT into the generic door state `transacting` instead of its own `filing`",
    rule: "directorate_report runs in the review's own `filing` state, with its own invoke (conformance audit N4; plan decision 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: '                AUTO_REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    AutoReportRequestSchema.make({\n                      abandonedBy: event.abandonedBy,\n                      reason: event.reason,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "filing",',
        replace:
          '                AUTO_REPORT: ({ context, event }) => ({\n                  context: admitFiling(\n                    context,\n                    AutoReportRequestSchema.make({\n                      abandonedBy: event.abandonedBy,\n                      reason: event.reason,\n                      requestId: event.requestId,\n                    })\n                  ),\n                  target: "transacting",',
      },
    ],
    guards: [
      {
        file: "test/review-filing.test.ts",
        title:
          "directorate_report and an unattended filing are each taken straight into the review's `filing` state, never run as a generic door job",
      },
    ],
    id: "N4c",
    mutation:
      "an open review takes AUTO_REPORT into the generic door state `transacting` instead of its own `filing`",
    rule: "an unattended filing runs in the review's own `filing` state, with its own invoke (conformance audit N4; plan decision 4)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "        if (superseded(location, activation)) {\n          return false;\n        }",
        replace: "        if (false) {\n          return false;\n        }",
      },
    ],
    guards: [
      {
        file: "test/station.test.ts",
        title:
          "during an overlapping reload, an event both activations hear is the new one's: the old one never takes the review back",
      },
    ],
    id: "N7",
    mutation:
      "an activation a newer one superseded on its Location still handles the events it hears: during an overlapping reload both activations handle each event",
    rule: "during an overlapping reload an event is handled once, by the newer activation (conformance audit N7)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "        if (Option.isSome(id) && !firstHearing(id.value.id)) {",
        replace: "        if (false) {",
      },
    ],
    guards: [
      {
        file: "test/station-tap.test.ts",
        title:
          "an event two Locations both hear is handled by the first, both shares, never by the second",
      },
    ],
    id: "N7b",
    mutation:
      "an event two activations of the process both hear (two Locations) is handled by each: the process-wide first-hearing ring is not consulted",
    rule: "an event two activations of the process hear is handled once, by the first (conformance audit N7)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/logic.ts",
        find: "            })\n        )\n      )\n    );\n\n  /** Resolves once every plugin-storage step",
        replace:
          "            })\n        )\n      ),\n      Effect.orDie\n    );\n\n  /** Resolves once every plugin-storage step",
      },
    ],
    guards: [
      {
        file: "test/ship-bounds.test.ts",
        title:
          "an automatic admission OpenCode never answers fails typed at its 20-second cap, AdmissionTimedOut, never a defect: the ship reads it as uncertain",
      },
    ],
    id: "N11",
    mutation:
      "an automatic admission that reaches its 20-second cap dies (`Effect.orDie`) instead of failing typed",
    rule: "an expected admission refusal is a typed failure the ship reads as uncertain, never a defect (conformance audit N11)",
  }),
  control({
    edits: [
      {
        file: "src/records/lease.ts",
        find: "      if (count > 0) {\n        return Promise.resolve();\n      }",
        replace:
          "      if (false) {\n        return Promise.resolve();\n      }",
      },
    ],
    guards: [
      {
        file: "test/records-lease.test.ts",
        title:
          "a holding placed by one module copy outlives that copy's activation while another copy holds it: the heartbeat goes on, and the lease goes with the last copy's release",
      },
    ],
    id: "Z1",
    mutation:
      "any release of the shared holding vacates the lease, though another module copy's activation still holds it",
    rule: "the lease file is vacated only by the process's last release, across module copies (lease holding machine)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/actor.ts",
        find: "    RECONCILE: ({ context }) => ({\n      context: { ...context, due: { ...context.due, reconcile: true } },\n    }),\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/machines-matrix.test.ts",
        title:
          "every event the Review machine can be sent is handled in every configuration it can be in, or cannot arrive there",
      },
    ],
    id: "M1",
    mutation:
      "the Review machine's root `RECONCILE` handler is removed: the event is dropped in every state",
    rule: "every event a live machine can be sent is handled in every configuration, or provably cannot arrive (the event × state matrix)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "    owed.entries = kept.filter((entry) => entry.location !== location);\n\n    return kept.filter((entry) => entry.location === location);",
        replace: "    owed.entries = [];\n\n    return kept;",
      },
    ],
    guards: [
      {
        file: "test/owed-events.test.ts",
        title:
          "an event one Location's tap owes is applied again only by that Location's tap: another Location's tap neither applies nor takes it",
      },
      {
        file: "test/owed-events.test.ts",
        title:
          "end to end, two Locations: an event owed for a review of the first is never applied by the second's tap, which never claims that review; the first's next activation applies it",
      },
    ],
    id: "Q1",
    mutation:
      "any Location's tap takes every owed event in the process, whichever Location's tap owed it",
    rule: "an incoming event auto-claims only this Location's aggregates: an owed event is applied again only by its own Location's tap (plan R2; acceptance audit defect 1)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "(yield* Clock.currentTimeMillis) + Duration.toMillis(SHARE_DEADLINE);\n\n        const gap",
        replace:
          "(yield* Clock.currentTimeMillis) + 2 * Duration.toMillis(SHARE_DEADLINE);\n\n        const gap",
      },
    ],
    guards: [
      {
        file: "test/owed-events.test.ts",
        title:
          "the gap and the replay share one SHARE_DEADLINE: the gap runs first, a new event waits for them 30 seconds at most, and what the replay had no time for stays owed for the next event",
      },
    ],
    id: "Q2",
    mutation:
      "the gap and the replay as the tap subscribes get twice the share deadline before the first event",
    rule: "a new event waits for the replay and the gap together SHARE_DEADLINE (30 s) at most (acceptance audit defect 2)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "          Effect.suspend(() => Fiber.awaitAll([...posting])).pipe(",
        replace: "          Effect.void.pipe(",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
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
        file: "src/feature/dispatch/events.ts",
        find: "            Cause.hasInterruptsOnly(cause)\n              ? owe\n",
        replace:
          "            Cause.hasInterruptsOnly(cause)\n              ? Effect.void\n",
      },
    ],
    guards: [
      {
        file: "test/tap-shares.test.ts",
        title:
          "a review write interrupted before it was answered (its activation closed first) owes its event to its Location's tap, and its review a reconciliation",
      },
    ],
    id: "Q6b",
    mutation: "a tap write interrupted before it was answered owes nothing",
    rule: "a tap write that may never have run owes its event, even when only an interruption says so (acceptance audit defect 6)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "        duration: CLOSE_DEADLINE,\n        orElse: () => Effect.fail(stillStandingDown),",
        replace:
          "        duration: Duration.times(CLOSE_DEADLINE, 2),\n        orElse: () => Effect.fail(stillStandingDown),",
      },
    ],
    guards: [
      {
        file: "test/station-tap.test.ts",
        title:
          "a boot waiting for a stand-down that never finishes gives up after 30 seconds: tools are refused as not ready, and the scan runs again 15 seconds later, once the activation takes commands",
      },
    ],
    id: "Q7",
    mutation:
      "the boot waits for a stand-down still draining twice the close's cap before it gives up",
    rule: "every waiter on a writer's stop waits CLOSE_DEADLINE (30 s) at most: the boot fails, and runs again, past it (acceptance audit defect 7)",
  }),
  control({
    edits: [
      {
        file: "src/records/lease.ts",
        find: "      if (\n        letGo ||\n",
        replace: "      if (\n",
      },
    ],
    guards: [
      {
        file: "test/records-lease.test.ts",
        title:
          "a module copy that found the shared holding just before its last user let it go cannot retain it: the lease is vacated only on the last release, and that copy places a fresh one",
      },
    ],
    id: "Q5",
    mutation:
      "`retain` reads only the holding machine's snapshot, which hears the last release only later, through its mailbox",
    rule: "the lease file is vacated only on the process's last release: no copy retains a holding its last user let go (acceptance audit defect 5)",
  }),
  control({
    edits: [
      {
        file: "src/records/lease.ts",
        find: "  delays: { heartbeat: () => HEARTBEAT_MS },",
        replace: "  delays: { heartbeat: () => 2 * HEARTBEAT_MS },",
      },
    ],
    guards: [
      {
        file: "test/records-lease.test.ts",
        title:
          "a live holder's heartbeat keeps it; 90 s without one is reclaimed",
      },
    ],
    id: "Q8",
    mutation: "the holding beats every 30 seconds instead of every 15",
    rule: "a held lease is refreshed HEARTBEAT_MS (15 s) after each heartbeat, by the holding machine's own timer (acceptance audit, heartbeat)",
  }),
  control({
    edits: [
      {
        file: "src/seal/sessions.ts",
        find: / {10}\? read\(`the seal \$\{id\}`, store\.find\(id\)\)\.pipe\(/u,
        replace: "          ? store.find(id).pipe(",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for an unlocked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q3",
    mutation:
      "a hook's lookup of the session's review loads the seal from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: a seal a hook loads is read within its deadline (acceptance audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/prefix.ts",
        find: / {6}beforeHookDeadline\(`the settings of \$\{directory\}`\),\n/u,
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "the Liaison's settings line read from a disk that never answers returns within 10 seconds, without the line",
      },
    ],
    id: "Q3b",
    mutation:
      "the session prefix reads the Liaison's settings from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: the unfrozen settings line is read within the deadline (acceptance audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/feature/dispatch/launch.ts",
        find: / {12}beforeHookDeadline\(`the seal \$\{id\}`\),\n/u,
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "the subagent hooks return within 10 seconds when the disk never answers: a resumed child's tool call, and a result for a reported review's launch",
      },
    ],
    id: "Q3c",
    mutation:
      "a resumed child's tool call reads its review's seal from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: the subagent hooks read a seal within the deadline (acceptance audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/feature/agents/access.ts",
        find: '        if (directorate) {\n          event.effect = "deny";',
        replace: '        if (false) {\n          event.effect = "deny";',
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for a locked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
    ],
    id: "Q4",
    mutation:
      "a Directorate dispatch whose review cannot be confirmed within the hook's deadline is left to the host's rules (allowed)",
    rule: "budget enforcement fails closed: a Directorate dispatch whose review the hook cannot confirm in time is refused, retryably (acceptance audit defect 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/prefix.ts",
        find: "          yield* unconfirmed(event);\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for an unlocked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for a locked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q4b",
    mutation:
      "a Directorate agent's request whose review cannot be resolved in time goes with every tool and no notice",
    rule: "budget enforcement fails closed: a Directorate agent's request whose review the hook cannot resolve in time is built as at lockdown (acceptance audit defect 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "    directory: base.directory,\n    hinted,\n",
        replace: "    directory: base.directory,\n    hinted: base.hinted,\n",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for a locked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q4c",
    mutation:
      "a hook looks the session's review up on the host and the disk even when the review its hint names runs here",
    rule: "the common case never waits: a hook decides from the hinted review's live actor, with no host or disk read (acceptance audit defect 4)",
  }),
  control({
    edits: [
      {
        file: "src/platform/claims.ts",
        find: "    table.yields.delete(key);\n    table.yielding.delete(key);\n",
        replace: "    table.yields.delete(key);\n",
      },
    ],
    guards: [
      {
        file: "test/claims.test.ts",
        title:
          "a handover that never settles is forgotten once its holder releases the claim: the key's next holder is asked through its own thunk",
      },
    ],
    id: "Q9",
    mutation:
      "a released claim keeps the handover asked of its old holder, which a later holder's askers then wait on",
    rule: "a handover belongs to its holder: once that holder released the claim, the key's next holder is asked through its own thunk (found by the test-isolation check)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "const OWED_KEPT = 512;",
        replace: "const OWED_KEPT = 1024;",
      },
    ],
    guards: [
      {
        file: "test/tap-shares.test.ts",
        title:
          "the process keeps 512 owed events: the 513th evicts the oldest, and the review whose event went is still owed a reconciliation",
      },
    ],
    id: "V1",
    mutation: "the process keeps 1024 owed events instead of 512",
    rule: "the owed events are kept 512 at most across the process, the oldest going first, and a review whose event went is still owed a reconciliation (docs truth pass)",
  }),
  control({
    edits: [
      {
        file: "src/platform/claims.ts",
        find: "      hint(owed.launches, call, seal);",
        replace: "      owed.launches.set(call, seal);",
      },
    ],
    guards: [
      {
        file: "test/claims.test.ts",
        title:
          "launch hints stay bounded: past 4096 the oldest goes, and its call's hook finds no hint",
      },
    ],
    id: "V2",
    mutation: "launch hints are never evicted",
    rule: "the launch hints are a few thousand at most: past 4096 the oldest goes (docs truth pass)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "export const FLUSH_DEADLINE = Duration.seconds(10);",
        replace: "export const FLUSH_DEADLINE = Duration.seconds(30);",
      },
    ],
    guards: [
      {
        file: "test/mailroom.test.ts",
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
        file: "src/platform/station.ts",
        find: "        const gap = yield* duties.gap(resubscribed).pipe(",
        replace:
          "        yield* replay(until);\n\n        const gap = yield* (until <= (yield* Clock.currentTimeMillis)\n          ? Effect.void\n          : duties.gap(resubscribed)\n        ).pipe(",
      },
    ],
    guards: [
      {
        file: "test/owed-events.test.ts",
        title:
          "the gap is never starved: three owed events whose writes use the whole window (each waits 12 seconds behind a long filing) still leave the gap run, first, as the tap subscribes",
      },
    ],
    id: "W1",
    mutation:
      "the owed events are replayed before the gap, which is skipped when the replay used the whole window",
    rule: "on every (re)subscription the gap is reconciled first and never skipped; the replay gets what is left of the window (acceptance audit 2, defect 1)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "          // Only once its share returned: a stop that interrupts it leaves the event in hand owed too.\n          next += 1;\n",
        replace: "",
      },
      {
        file: "src/platform/station.ts",
        find: '          yield* shared(\n            "review",\n            entry.event,',
        replace:
          '          next += 1;\n\n          yield* shared(\n            "review",\n            entry.event,',
      },
    ],
    guards: [
      {
        file: "test/owed-events.test.ts",
        title:
          "an owed event whose replay a stop interrupts before its write is posted stays owed, with those after it",
      },
    ],
    id: "W2",
    mutation:
      "the replay counts an owed event done before its share returns, so a stop in its write drops it",
    rule: "an owed event the replay had in hand when a stop interrupted it stays owed (acceptance audit 2, defect 2)",
  }),
  control({
    edits: [
      {
        file: "src/feature/agents/access.ts",
        find: "        child !== undefined || agentNamed(caller) !== undefined;",
        replace:
          "        child !== undefined || agentNamed(event.agent) !== undefined;",
      },
    ],
    guards: [
      {
        file: "test/hook-bounds.test.ts",
        title:
          "a dispatch whose request names no agent is judged by the session's agent: a Directorate agent's launch of any subagent is refused when its review cannot be confirmed within 10 seconds; another agent's is never refused because a lookup timed out",
      },
    ],
    id: "W3",
    mutation:
      "the fail-closed dispatch rule judges the caller by the request's agent alone, not the session's agent a request that names none resolves to",
    rule: "any subagent a Directorate agent launches, named or resolved from its session, is refused when its review cannot be confirmed in time (acceptance audit 2, defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/platform/mailroom.ts",
        find: "export const CLOSE_DEADLINE = Duration.seconds(30);",
        replace: "export const CLOSE_DEADLINE = Duration.seconds(60);",
      },
    ],
    guards: [
      {
        file: "test/ship-landed.test.ts",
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
        file: "src/platform/mailroom.ts",
        find: "export const HOOK_DEADLINE = Duration.seconds(10);",
        replace: "export const HOOK_DEADLINE = Duration.seconds(20);",
      },
    ],
    guards: [
      {
        file: "test/tap-shares.test.ts",
        title:
          "a host event whose ship cannot be brought up within the hook deadline fails the ship loop's share, and that ship reconciles from the host's record once it can: the event is not lost",
      },
    ],
    id: "W5",
    mutation: "a hook's deadline is 20 seconds",
    rule: "a test that claims the hook deadline asserts it to the second (acceptance audit 2, weak test 2)",
  }),
];
