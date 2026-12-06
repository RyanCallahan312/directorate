import { control, regression } from "../control.ts";

export const station = [
  control({
    edits: [
      {
        file: "src/platform/claims.ts",
        find: "if (table.holders.get(key) !== holder) {",
        replace: "if (!table.holders.has(key)) {",
      },
    ],
    guards: [
      {
        failure: "Expected values to be strictly equal:",
        file: "test/pure-platform/claims.ts",
        title: "claims are exclusive and only their holder may release them",
      },
    ],
    id: "D1",
    mutation: "a non-holder can release the incumbent holder's claim",
    rule: "a claim is released only by its holder, after its writer has stopped (Directive 1)",
  }),
  control({
    edits: [
      {
        file: "src/platform/station.ts",
        find: "    const holding = yield* leaseScopeUnder(mailroom.afterDrain);",
        replace: "    const holding = yield* leaseScopeUnder(stationScope);",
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
        file: "src/platform/claims/session-hints.ts",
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
        failure: "the superseded tap never handles the event",
        file: "test/controls/fixtures/boundaries.test.ts",
        title: "the superseded Station tap never applies a same-Location event",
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
        find: "Option.exists(decodeId(event), ({ id }) => !firstHearing(id))",
        replace: "false",
      },
    ],
    guards: [
      {
        failure:
          "the second Location's tap never handled the event the first heard",
        file: "test/inmemory-runtime/station-tap.ts",
        title: "an event two Locations both hear is applied only once",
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
        file: "src/platform/station/route-effect.ts",
        find: "Option.exists(decodeId(event), ({ id }) => !firstHearing(id))",
        replace:
          '!firstHearing(Option.match(decodeId(event), { onNone: () => "", onSome: ({ id }) => id }))',
      },
    ],
    guards: [
      {
        failure: "a second ID-less event is not deduplicated against the first",
        file: "test/inmemory-runtime/station-tap.ts",
        title:
          "routable events without IDs both reach applyEvent without sharing a dedup slot, while a valid-ID replay is deduplicated",
      },
    ],
    id: "N7c",
    mutation:
      "events without an ID are hashed under a shared fallback dedup key, dropping every ID-less event after the first",
    rule: "routable events without IDs bypass first-hearing deduplication and never share a dedup slot",
  }),
  control({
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
        failure: "at 30 seconds the boot gave up",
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
        file: "src/platform/claims/session-hints.ts",
        find: "      retainNewest(table.launches, call, LaunchHint.make({ seal, session }));",
        replace:
          "      table.launches.set(call, LaunchHint.make({ seal, session }));",
      },
    ],
    guards: [
      {
        failure: "false == true",
        file: "test/pure-platform/claims.ts",
        title:
          "launch hints retain the session and seal, consume once, and evict the oldest past 4096",
      },
    ],
    id: "V2",
    mutation: "launch hints are never evicted",
    rule: "the launch hints are a few thousand at most: past 4096 the oldest goes (docs truth pass)",
  }),
  control({
    edits: [
      {
        file: "src/platform/stored.ts",
        find: 'Schema.Finite.pipe(Schema.brand("EpochMillis"))',
        replace: 'Schema.Int.pipe(Schema.brand("EpochMillis"))',
      },
    ],
    guards: [
      {
        failure: "accept legacy finite epoch",
        file: "test/arbitraries.test.ts",
        title:
          "the epoch codec round-trips every legacy finite edge without projecting through Date",
      },
    ],
    id: "KEPOCH",
    mutation: "reject fractional and unsafe stored epochs",
    rule: "the epoch brand preserves the legacy finite domain, not just integers",
  }),
];
