import { control, regression } from "../control.ts";

export const station = [
  control({
    edits: [
      {
        file: "src/platform/claims.ts",
        find: "    return Effect.promise(() => handover);",
        replace:
          '    return Effect.promise(() => handover).pipe(Effect.onInterrupt(() => Effect.sync(() => releaseUnsafe(table, key, table.holders.get(key) ?? ""))));',
      },
    ],
    guards: [
      {
        failure: "the holder keeps its claim until it has stepped down",
        file: "test/pure-platform/claims.ts",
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
        file: "src/platform/station.ts",
        find: "    const holding = leaseScopeUnder(mailroom.afterDrain);",
        replace: "    const holding = leaseScopeUnder(stationScope);",
      },
    ],
    guards: [
      {
        failure: "the lease stays while a writer commits",
        file: "test/plugin-core/chaos.test.ts",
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
        file: "src/platform/station/tap-shares.ts",
        find: "        ).pipe(Effect.andThen(missed(share, event)))",
        replace: "        )",
      },
    ],
    guards: [
      {
        failure: "the failed share's event is marked to reconcile",
        file: "test/inmemory-runtime/station-tap.ts",
        title:
          "a share that fails marks the event to reconcile, and the next event is still heard",
      },
      {
        failure: "the overdue share's event is marked to reconcile",
        file: "test/inmemory-runtime/station-tap.ts",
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
        file: "src/platform/station/events-effect.ts",
        find: `let first = Option.some(
          yield* readChunk.pipe(Effect.forkIn(scope, { startImmediately: true }))
        );`,
        replace: "let first = Option.none();",
      },
    ],
    guards: [
      {
        failure:
          "the event the host sent while the gap was reconciled is heard",
        file: "test/inmemory-runtime/station-tap.ts",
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
        find: "        Effect.timeoutOrElse({\n          duration: TOOL_DEADLINE,\n          orElse: () => Effect.fail(stationStarting),\n        }),\n",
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
        failure: "the hook stopped waiting at its 10-second deadline",
        file: "test/inmemory-runtime/station-tap.ts",
        title:
          "the Gate waits with deadlines: a tool is refused as still starting after 120 seconds, a hook is inert after 10",
      },
    ],
    id: "A6",
    mutation:
      "the Gate's admit and serving wait for the Station without a deadline",
    rule: "a tool waits for the Gate at most 120 s and a hook at most 10 s (audit N13)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/station/boot-effect.ts",
        find: '    const opened = yield* mailroom.opened.pipe(\n      Effect.timeoutOrElse({\n        duration: CLOSE_DEADLINE,\n        orElse: () => Effect.fail(stillStandingDown),\n      })\n    );\n\n    if (!opened) {\n      return yield* new MailroomClosed({ key: "the Directorate" });\n    }\n',
        replace: "",
      },
    ],
    guards: [
      {
        failure: "no boot ran while the activation refused its writers",
        file: "test/inmemory-runtime/station-tap.ts",
        title:
          "a lease taken again while the last stand-down still drains boots only once the activation takes commands again, and a boot it refused is retried",
      },
    ],
    id: "F2",
    mutation:
      "the boot scan runs as soon as the lease is granted, while the activation still stands down",
    rule: "the boot runs only once the activation takes commands again (final audit defect 2)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/session-hints.ts",
        find: "      if (table.seals.get(session) === seal) {\n        table.seals.delete(session);",
        replace: "      if (true) {\n        table.seals.delete(session);",
      },
    ],
    guards: [
      {
        failure: "the newer review's hint stays",
        file: "test/pure-platform/claims.ts",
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
        file: "src/platform/station/route-effect.ts",
        find: "      if (superseded(input.location, input.activation)) {\n        return continueTap;\n      }",
        replace: "      if (false) {\n        return continueTap;\n      }",
      },
    ],
    guards: [
      {
        failure: "no writer passed back and forth",
        file: "test/ship-lifecycle/station.test.ts",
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
        file: "src/platform/station/route-effect.ts",
        find: "      if (Option.isSome(id) && !firstHearing(id.value.id)) {",
        replace: "      if (false) {",
      },
    ],
    guards: [
      {
        failure:
          "the second Location's tap never handled the event the first heard",
        file: "test/inmemory-runtime/station-tap.ts",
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
        file: "src/platform/owed-events.ts",
        find: "    owed.entries = kept.filter((entry) => entry.location !== location);\n\n    return kept.filter((entry) => entry.location === location);",
        replace: "    owed.entries = [];\n\n    return kept;",
      },
    ],
    guards: [
      {
        failure:
          "another Location's tap never applies the event it does not owe",
        file: "test/ship-lifecycle/owed-events.test.ts",
        title:
          "an event one Location's tap owes is applied again only by that Location's tap: another Location's tap neither applies nor takes it",
      },
      {
        failure: "the second Location's tap never claimed the first's review",
        file: "test/ship-lifecycle/owed-events.test.ts",
        title:
          "end to end, two Locations: an event owed for a review of the first is never applied by the second's tap, which never claims that review; the first's next activation applies it",
      },
    ],
    id: "Q1",
    mutation:
      "any Location's tap takes every owed event in the process, whichever Location's tap owed it",
    rule: "an incoming event auto-claims only this Location's aggregates: an owed event is applied again only by its own Location's tap (plan R2; acceptance audit defect 1)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/station/mark-effect.ts",
        find: "    const until = openReplayWindowAt(yield* DateTime.now);",
        replace:
          "    const until = DateTime.addDuration(yield* DateTime.now, Duration.times(SHARE_DEADLINE, 2));",
      },
    ],
    guards: [
      {
        failure:
          "a new event waited 60s for the replay and the gap: no more than 30s",
        file: "test/ship-lifecycle/owed-events.test.ts",
        title:
          "the gap and the replay share one SHARE_DEADLINE: the gap runs first, a new event waits for them 30 seconds at most, and what the replay had no time for stays owed for the next event",
      },
    ],
    id: "Q2",
    mutation:
      "the gap and the replay as the tap subscribes get twice the share deadline before the first event",
    rule: "a new event waits for the replay and the gap together SHARE_DEADLINE (30 s) at most (acceptance audit defect 2)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/station/boot-effect.ts",
        find: "        duration: CLOSE_DEADLINE,\n        orElse: () => Effect.fail(stillStandingDown),",
        replace:
          "        duration: Duration.times(CLOSE_DEADLINE, 2),\n        orElse: () => Effect.fail(stillStandingDown),",
      },
    ],
    guards: [
      {
        failure: "at 30 seconds the boot gave up waiting for the stand-down",
        file: "test/inmemory-runtime/station-tap.ts",
        title:
          "a boot waiting for a stand-down that never finishes gives up after 30 seconds: tools are refused as not ready, and the scan runs again 15 seconds later, once the activation takes commands",
      },
    ],
    id: "Q7",
    mutation:
      "the boot waits for a stand-down still draining twice the close's cap before it gives up",
    rule: "every waiter on a writer's stop waits CLOSE_DEADLINE (30 s) at most: the boot fails, and runs again, past it (acceptance audit defect 7)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/claims.ts",
        find: "  table.yields.delete(key);\n  table.yielding.delete(key);\n",
        replace: "  table.yields.delete(key);\n",
      },
    ],
    guards: [
      {
        failure: "the key's next holder was asked through its own thunk",
        file: "test/pure-platform/claims.ts",
        title:
          "a handover that never settles is forgotten once its holder releases the claim: the key's next holder is asked through its own thunk",
      },
    ],
    id: "Q9",
    mutation:
      "a released claim keeps the handover asked of its old holder, which a later holder's askers then wait on",
    rule: "a handover belongs to its holder: once that holder released the claim, the key's next holder is asked through its own thunk (found by the test-isolation check)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/owed-events.ts",
        find: "const OWED_KEPT = 512;",
        replace: "const OWED_KEPT = 1024;",
      },
    ],
    guards: [
      {
        failure: "the 513th owed event evicted the oldest",
        file: "test/ship-lifecycle/tap-shares.test.ts",
        title:
          "the process keeps 512 owed events: the 513th evicts the oldest, and the review whose event went is still owed a reconciliation",
      },
    ],
    id: "V1",
    mutation: "the process keeps 1024 owed events instead of 512",
    rule: "the owed events are kept 512 at most across the process, the oldest going first, and a review whose event went is still owed a reconciliation (docs truth pass)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/writer-carryover.ts",
        find: "      retainNewest(owed.launches, call, seal);",
        replace: "      owed.launches.set(call, seal);",
      },
    ],
    guards: [
      {
        failure: "the 4097th launch hint evicted the oldest",
        file: "test/pure-platform/claims.ts",
        title:
          "launch hints stay bounded: past 4096 the oldest goes, and its call's hook finds no hint",
      },
    ],
    id: "V2",
    mutation: "launch hints are never evicted",
    rule: "the launch hints are a few thousand at most: past 4096 the oldest goes (docs truth pass)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/station/mark-effect.ts",
        find: "    const gap = yield* duties\n      .gap(input.resubscribed)\n      .pipe(",
        replace:
          "    yield* replay(input.location, until);\n\n    const gap = yield* (remainingReplay(until, yield* DateTime.now) <= 0\n      ? Effect.void\n      : duties.gap(input.resubscribed)\n    ).pipe(",
      },
    ],
    guards: [
      {
        failure: "the gap ran once, at once, before the replay used the window",
        file: "test/ship-lifecycle/owed-events.test.ts",
        title:
          "the gap is never starved: three owed events whose writes use the whole window (each waits 12 seconds behind a long filing) still leave the gap run, first, as the tap subscribes",
      },
    ],
    id: "W1",
    mutation:
      "the owed events are replayed before the gap, which is skipped when the replay used the whole window",
    rule: "on every (re)subscription the gap is reconciled first and never skipped; the replay gets what is left of the window (acceptance audit 2, defect 1)",
  }),
  regression({
    edits: [
      {
        file: "src/platform/station/replay.ts",
        find: "\n        handled += 1;\n",
        replace: "",
      },
      {
        file: "src/platform/station/replay.ts",
        find: '        yield* shared(\n          "review",\n          entry.event,',
        replace:
          '        handled += 1;\n\n        yield* shared(\n          "review",\n          entry.event,',
      },
    ],
    guards: [
      {
        failure: "the event in hand is owed again, ahead of the one after it",
        file: "test/ship-lifecycle/owed-events.test.ts",
        title:
          "an owed event whose replay a stop interrupts before its write is posted stays owed, with those after it",
      },
    ],
    id: "W2",
    mutation:
      "the replay counts an owed event done before its share returns, so a stop in its write drops it",
    rule: "an owed event the replay had in hand when a stop interrupted it stays owed (acceptance audit 2, defect 2)",
  }),
];
