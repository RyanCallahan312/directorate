import { control } from "../control.ts";

export const shipOffice = [
  control({
    edits: [
      {
        file: "src/workflow/ship/storage.ts",
        find: "      const committed = yield* writeRecord(sessionID, planRendered(current));",
        replace:
          "      const ship = planRendered(current);\n      yield* host.storage.set(storageKey(sessionID), toStored(ship));\n      const committed = { owned: storage.owns(ship), ship, version: written };",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-bounds.test.ts",
        title:
          "Ship write numbers count prompt intent and render writes, not attach intent or no-op render",
      },
    ],
    id: "KRENDER",
    mutation: "do not advance the Ship write number after a render write",
    rule: "a successful physical render write advances the same counter as prompt writes",
  }),
  control({
    edits: [
      {
        file: "src/workflow/ship/office/hooks.ts",
        find: 'import type { ShipWriters } from "./writers.ts";',
        replace:
          'import { isUnheard } from "./writers.ts";\nimport type { ShipWriters } from "./writers.ts";\n\nclass ShipEventUnheard extends Schema.TaggedError<ShipEventUnheard>()(\n  "ShipEventUnheard",\n  { session: Schema.String }\n) {}',
      },
      {
        file: "src/workflow/ship/office.ts",
        find: "const renderPlan = renderShipPlan(writers, storage, replies.renders);",
        replace:
          "const renderPlan = renderShipPlan(writers, storage, replies.renders, replies.hooks);",
      },
      {
        file: "src/workflow/ship/office/hooks.ts",
        find: /(?<signature>export const renderShipPlan =\s*\(\s*)\{ deliver, runsHere \}: HookWriters,/u,
        replace:
          '$<signature>{ deliver, runsHere, wanted }: HookWriters & Pick<ShipWriters, "wanted">,',
      },
      {
        file: "src/workflow/ship/office/hooks.ts",
        find: 'renders: ShipReplies["Service"]["renders"]',
        replace:
          'renders: ShipReplies["Service"]["renders"],\n  hooks: ShipReplies["Service"]["hooks"]',
      },
      {
        file: "src/workflow/ship/office/hooks.ts",
        find: "      if (Option.isNone(shown)) {\n        return;\n      }\n",
        replace:
          '      if (Option.isNone(shown)) {\n        return;\n      }\n\n      if (yield* wanted(sessionID)) {\n        const terminal = yield* deliver(hooks, sessionID, (requestId) => ({\n          at: Number.MAX_SAFE_INTEGER,\n          reason: undefined,\n          requestId,\n          type: "TERMINAL" as const,\n        }));\n\n        if (Result.isFailure(terminal) && isUnheard(terminal.failure)) {\n          return yield* new ShipEventUnheard({ session: sessionID });\n        }\n      }\n',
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
        file: "src/workflow/ship/storage.ts",
        find: "    drop: (sessionID: SessionId) =>\n      guarded(\n        sessionID,\n        settle(sessionID).pipe(Effect.andThen(drop(sessionID)))\n      ),",
        replace:
          "    drop: (sessionID: SessionId) =>\n      settle(sessionID).pipe(Effect.andThen(drop(sessionID))),",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-bounds.test.ts",
        title:
          "Ship deletion cannot remove a record while the render holds its write permit",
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
        file: "src/workflow/ship/effect/attached.ts",
        find: "        Effect.andThen(stamp.stamped(input.seal, input.write.id)),",
        replace:
          "        Effect.andThen(stamp.stamped(input.seal, input.write.id).pipe(Effect.uninterruptible)),",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-bounds.test.ts",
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
        file: "src/workflow/ship/effect/stamp.ts",
        find: "                return Effect.succeedSome<ShipId | undefined>(found.ship);",
        replace:
          "                return Effect.fail(new StampUnanswered({ message: causeMessage(cause) }));",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-bounds.test.ts",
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
        file: "src/workflow/ship/office/host-events.ts",
        find: "yield* admitEvent(sessionID, event);",
        replace:
          'yield* admitEvent(sessionID, event).pipe(Effect.catchTag("ShipEventUnheard", () => Effect.void));',
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/tap-shares.test.ts",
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
        file: "src/workflow/ship/effect/stamp.ts",
        find: "        : stamped(seal, ship).pipe(Effect.map(Option.some<ShipId | undefined>))",
        replace:
          '        : Effect.fail(new StampUnanswered({ message: "read the record" }))',
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-bounds.test.ts",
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
        file: "src/workflow/ship/office/writers.ts",
        find: /\n +yield\* Effect\.addFinalizer\(\(\) => writer\.landed\(sessionID\)\);/u,
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-landed.test.ts",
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
        file: "src/workflow/ship/office/hooks.ts",
        find: /\.pipe\(beforeHookDeadline\(`the ship of \$\{sessionID\}`\)\)/u,
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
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
        file: "src/workflow/ship/prompt.ts",
        find: "            })\n        )\n      )\n    );\n\n  return { ...promptFor(host, desk), capped }",
        replace:
          "            })\n        )\n      ),\n      Effect.orDie\n    );\n\n  return { ...promptFor(host, desk), capped }",
      },
    ],
    guards: [
      {
        file: "test/ship-lifecycle/ship-bounds.test.ts",
        title:
          "an automatic admission OpenCode never answers fails typed at its 20-second cap, AdmissionTimedOut, never a defect: the ship reads it as uncertain",
      },
    ],
    id: "N11",
    mutation:
      "an automatic admission that reaches its 20-second cap dies (`Effect.orDie`) instead of failing typed",
    rule: "an expected admission refusal is a typed failure the ship reads as uncertain, never a defect (conformance audit N11)",
  }),
];
