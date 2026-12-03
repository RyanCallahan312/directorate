import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Arbitrary, Effect, Option, Schema } from "effect";
import { initialTransition, StateMachine, transition } from "xstate";

import {
  ModelRef,
  PanelSeat,
  SeatSpecSchema,
} from "../src/feature/dispatch/seat.ts";
import { SettingsJson } from "../src/feature/settings/file.ts";
import { bindingClaim } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { pumpMachine } from "../src/platform/pump/machine/machine.ts";
import { RequestIdSchema } from "../src/platform/reply-channel.ts";
import { stationMachine } from "../src/platform/station/machine/machine.ts";
import { EpochMillis } from "../src/platform/stored.ts";
import { BeatOutputSchema } from "../src/records/lease/protocol.ts";
import { SealJson } from "../src/seal/record.ts";
import { LineRef, RepoPath } from "../src/seal/repo-path.ts";
import { SealInputSchema } from "../src/workflow/review/binding.ts";
import { bindingMachine } from "../src/workflow/review/binding/machine/machine.ts";
import { reviewMachine } from "../src/workflow/review/machine/machine.ts";
import {
  EpilogueOutputSchema,
  FilingInputSchema,
  ForeignRecoveryLifetimeValueSchema,
  FreshInputSchema,
  FreshOutputSchema,
  IdInputSchema,
  ProbeOutputSchema,
  RefreshInputSchema,
  RequestInputSchema,
  ReviewRecoveryTurnSchema,
  SealInputSchema as ReviewSealInputSchema,
  SettingsOutputSchema,
  TransactedSchema,
} from "../src/workflow/review/protocol.ts";
import { Window } from "../src/workflow/review/window.ts";
import { parseShipCommand } from "../src/workflow/ship/command.ts";
import {
  CommandTrigger,
  JobSchema,
  MovedTrigger,
} from "../src/workflow/ship/job.ts";
import { shipMachine } from "../src/workflow/ship/machine/machine.ts";
import { handover } from "../src/workflow/ship/machine/selectors.ts";
import { HandoverSchema } from "../src/workflow/ship/protocol.ts";
import { BootIdSchema } from "../src/workflow/ship/run.ts";
import { ShipState, StepFromStored } from "../src/workflow/ship/state.ts";
import {
  bindingStart,
  finiteEpochText,
  lineRef,
  machineSchemaRoots,
  modelRef,
  panelRequest,
  pumpAsk,
  repoPath,
  reviewForeignOutcome,
  reviewForeignTurn,
  reviewRecoveryTurn,
  reviewStart,
  seat,
  seatSpec,
  shipStep,
  stationSubscription,
  window,
} from "./arbitraries.ts";
import {
  assertRegisteredCodecs,
  codecBoundaries,
} from "./arbitraries/boundaries.ts";
import { inspectPrivate } from "./arbitraries/private.ts";
import { assertShipRoots } from "./arbitraries/ship.ts";
import {
  source,
  substitute,
  withFixtures,
} from "./arbitraries/source-fixtures.ts";
import {
  assertJsonCodecInventory,
  shipWriter,
  wireRoots,
} from "./arbitraries/wire.ts";
import { machines } from "./machines/fixtures.ts";
import { check } from "./property.ts";
import { epochs } from "./wire/cases.ts";

const runs = 1000;
const seed = "directorate-arbitraries-v1";
const size = 4;

const samples = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  observe: (value: A) => void
) => {
  const rootSeed = `${seed}:${name}`;

  return Arbitrary.sampleEffect(arbitrary, {
    count: runs,
    seed: rootSeed,
    size,
  }).pipe(
    Effect.map((values) => {
      assert.equal(values.length, runs);

      for (const [index, value] of values.entries()) {
        assert.doesNotThrow(
          () => observe(value),
          `${name}, seed=${rootSeed}, accepted sample ${index + 1}/${runs}`
        );
      }

      return values;
    }),
    Effect.asVoid
  );
};

const sampled = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  observe: (value: A) => void
) =>
  Effect.runPromise(
    check(
      arbitrary,
      (value) =>
        Effect.try(() => {
          observe(value);

          return true;
        }),
      { runs, seed: `${seed}:${name}`, size }
    )
  );

const codecRoundTrip = <T, I>(
  schema: Schema.Codec<T, I>,
  options?: Parameters<typeof Schema.decodeUnknownSync>[1]
) => {
  const encode = Schema.encodeSync(schema);
  const decode = Schema.decodeUnknownSync(schema, options);

  return (value: T) => {
    const wire = encode(value);

    assert.deepEqual(encode(decode(wire)), wire);
  };
};

test("stored codec inventory classifies every JSON text boundary", async () => {
  const lease = "records/lease/file.ts";
  const ship = "workflow/ship/storage.ts";

  const leaseProbe = substitute(
    source(lease),
    "const StoredLease = Schema.fromJsonString(",
    "const wireText = fromText;\nconst StoredLease = wireText("
  );

  const renamedShip = source(ship).replaceAll(/\bstorageKey\b/gu, "renamedKey");

  const [, found] = await Promise.all([
    assertJsonCodecInventory(),
    withFixtures(
      {
        "records/boundary-probe.cts": `const codec = async () => {
  const { fromJsonString, String } = await import("effect/Schema");
  const legacy = fromJsonString(String);
  return legacy;
};
void codec;
`,
        "records/boundary-probe.mts": `import { fromJsonString as fromText, String } from "effect/Schema";
export const added = fromText(String);
`,
        "records/boundary-probe.tsx": `import type { Plugin } from "@opencode/plugin/effect";
export const store = ({ storage }: Plugin.Context) => {
  const { set: put } = storage;
  return put("inventory-extra", null);
};
`,
        [lease]: `import { fromJsonString as fromText } from "effect/Schema";
${leaseProbe}
// const ignored = Schema.fromJsonString(Schema.String);
export const exampleText = "host.storage.set('example', null)";
export const domain = (input: { fromJsonString: () => number; storage: { set: () => number } }) =>
  [input.fromJsonString(), input.storage.set()];
`,
        [ship]: substitute(
          renamedShip,
          "=> `ship-attach:",
          "=> `ship-checkpoint:"
        ),
      },
      codecBoundaries
    ),
  ]);

  const additions = [
    "json:records/boundary-probe.cts#legacy",
    "json:records/boundary-probe.mts#added",
    "storage:records/boundary-probe.tsx#inventory-extra",
  ];

  assert.throws(
    () => assertRegisteredCodecs(found),
    /Stored boundary inventory changed/u
  );

  for (const identity of additions) {
    assert.ok(found.includes(identity), identity);
  }

  const replaced = "storage:workflow/ship/storage.ts#ship-checkpoint:*";
  const original = "storage:workflow/ship/storage.ts#ship-attach:*";

  assert.ok(found.includes(replaced));
  assert.ok(!found.includes(original));

  const sameCount = found.filter((identity) => !additions.includes(identity));

  assert.throws(
    () => assertRegisteredCodecs(sameCount),
    /Stored boundary inventory changed/u
  );
  assertRegisteredCodecs(
    sameCount
      .map((identity) => (identity === replaced ? original : identity))
      .toSorted()
  );
});

test("each stored root generates 1,000 re-decodable canonical wire values", async (t) => {
  const { ship, ...roots } = await wireRoots();

  await Promise.all(
    Object.entries(roots).map(([name, { arbitrary, schema }]) =>
      t.test(name, () => {
        const validate = codecRoundTrip(
          Schema.make<Schema.Codec<unknown, unknown>>(schema.ast),
          name === "settings" ? { onExcessProperty: "error" } : undefined
        );

        return Effect.runPromise(samples(name, arbitrary, validate));
      })
    )
  );

  await t.test("ship uses the plugin storage writer and reader shape", () => {
    const decode = Schema.decodeUnknownSync(ShipState);
    const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

    return Effect.runPromise(
      samples("ship", ship.arbitrary, (value) => {
        const wire = shipWriter(value);

        assert.equal(shipWriter(decode(decodeJson(wire))), wire);
      })
    );
  });
});

const rootCounts = new Map(
  Object.entries({
    activation: 6,
    binding: 36,
    dispatch: 10,
    holding: 10,
    observer: 9,
    pump: 33,
    review: 54,
    ship: 76,
    station: 23,
  })
);

test("Ship registers the exact historical roots and new invoke outputs", () => {
  assertShipRoots(machineSchemaRoots(shipMachine).roots);
});

const reviewLogicSchemas = {
  capture: { input: RequestInputSchema, output: TransactedSchema },
  epilogue: { input: ReviewSealInputSchema, output: EpilogueOutputSchema },
  file: { input: FilingInputSchema, output: TransactedSchema },
  foreignRecoveryLifetime: {
    input: ReviewRecoveryTurnSchema,
    output: ForeignRecoveryLifetimeValueSchema,
  },
  fresh: { input: FreshInputSchema, output: FreshOutputSchema },
  probe: { input: ReviewSealInputSchema, output: ProbeOutputSchema },
  reconcile: { input: ReviewSealInputSchema, output: TransactedSchema },
  refresh: { input: RefreshInputSchema, output: TransactedSchema },
  restore: { input: IdInputSchema, output: TransactedSchema },
  settings: { input: ReviewSealInputSchema, output: SettingsOutputSchema },
  transact: { input: RequestInputSchema, output: TransactedSchema },
  wake: { input: ReviewSealInputSchema, output: TransactedSchema },
};

const reviewRoots = [
  "actions.line.params",
  "actions.recoverForeign.params",
  "actions.trip.params",
  "context",
  "events.AUTO_REPORT",
  "events.GET_SETTINGS_LINE",
  "events.LAUNCH",
  "events.RECONCILE",
  "events.RECOVERED_FOREIGN",
  "events.REFRESH",
  "events.REPORT",
  "events.STORE_CHANGED",
  "events.TAKE_ORIGIN",
  "events.TRANSACT",
  "events.YIELD",
  "events.cancel",
  "input",
  "internalEvents.CLOCK_SYNC",
  "internalEvents.WINDOW_CHANGED",
  "state.capturing.context",
  "state.closing.context",
  "state.closing.filing.input",
  "state.closing.refreshing.input",
  "state.closing.transacting.input",
  "state.open.context",
  "state.open.settings.frozen.input",
  "state.open.work.filing.input",
  "state.open.work.reconcilingForeign.input",
  "state.open.work.refreshing.input",
  "state.open.work.transacting.input",
  ...Object.keys(reviewLogicSchemas).flatMap((name) => [
    `logic.${name}.input`,
    `logic.${name}.output`,
  ]),
];

const reviewRootArbitraries = new Map<string, Arbitrary.Arbitrary<unknown>>([
  ["review.actions.recoverForeign.params", reviewForeignTurn],
  ["review.events.RECOVERED_FOREIGN", reviewForeignOutcome],
  ["review.logic.foreignRecoveryLifetime.input", reviewRecoveryTurn],
  ["review.state.open.work.reconcilingForeign.input", reviewForeignTurn],
]);

test("registered Review jobs use the declared input and output schema identities", () => {
  const { roots } = machineSchemaRoots(reviewMachine);
  const schemas = new Map(roots.map(({ name, schema }) => [name, schema]));

  for (const [job, declarations] of Object.entries(reviewLogicSchemas)) {
    for (const [side, schema] of Object.entries(declarations)) {
      const path = `review.logic.${job}.${side}`;

      assert.equal(schemas.get(path)?.ast, schema.ast, path);
    }
  }
});

test("the Review recovery lifetime takes a turn and returns only undefined", () => {
  const { roots } = machineSchemaRoots(reviewMachine);

  const input = roots.find(
    ({ name }) => name === "review.logic.foreignRecoveryLifetime.input"
  );

  const output = roots.find(
    ({ name }) => name === "review.logic.foreignRecoveryLifetime.output"
  );

  assert.ok(input);
  assert.ok(output);
  assert.equal(input.schema.ast, ReviewRecoveryTurnSchema.ast);
  assert.equal(output.schema.ast, ForeignRecoveryLifetimeValueSchema.ast);
  assert.equal(output.schema.ast, Schema.Undefined.ast);

  const readInput = Schema.decodeUnknownSync(Schema.toType(input.schema));
  const readOutput = Schema.decodeUnknownSync(Schema.toType(output.schema));

  assert.equal(readInput(0), 0);
  assert.equal(readInput(1), 1);
  const absent = undefined;
  assert.equal(readOutput(absent), undefined);

  for (const value of [
    -1,
    0.5,
    "1",
    undefined,
    null,
    false,
    {},
    Number.NaN,
    Infinity,
  ]) {
    assert.throws(() => readInput(value), Schema.SchemaError);
  }

  for (const value of [0, 1, "1", null, false, {}]) {
    assert.throws(() => readOutput(value), Schema.SchemaError);
  }
});

test("every real machine and registered logic schema decodes 1,000 generated values", async (t) => {
  const settlement = await inspectPrivate(
    new URL("../src/feature/dispatch/machine/machine.ts", import.meta.url),
    "settlement",
    Schema.is(Schema.instanceOf(StateMachine))
  );

  const all = [...machines.map((entry) => entry.machine), settlement];

  assert.deepEqual(
    all.map(({ id }) => id).toSorted(),
    [...rootCounts.keys()].toSorted()
  );

  await Promise.all(
    all.map((machine) =>
      t.test(machine.id, async () => {
        const { roots } = machineSchemaRoots(machine);
        const heartbeatOutcomes = new Set<string>();

        if (machine.id === "review") {
          const names = roots.map(({ name }) => name.slice("review.".length));

          assert.deepEqual(names.toSorted(), reviewRoots.toSorted());
        }

        await Effect.runPromise(
          Effect.forEach(
            roots,
            ({ name, schema }) => {
              const decode = Schema.decodeUnknownSync(Schema.toType(schema));

              const arbitrary =
                reviewRootArbitraries.get(name) ?? Arbitrary.schema(schema);

              return samples(name, arbitrary, (value) => {
                const decoded = decode(value);

                if (name === "holding.logic.beat.output") {
                  heartbeatOutcomes.add(
                    BeatOutputSchema.match(
                      Schema.decodeUnknownSync(BeatOutputSchema)(decoded),
                      {
                        LeaseKept: () => "kept",
                        LeaseLost: () => "lost",
                      }
                    )
                  );
                }
              });
            },
            { discard: true }
          )
        );

        assert.equal(roots.length, rootCounts.get(machine.id));

        if (machine.id === "holding") {
          assert.deepEqual(heartbeatOutcomes, new Set(["kept", "lost"]));
        }
      })
    )
  );
});

test("correlated high-filter and canonical path generators reach their real decoders", async () => {
  const results = await Promise.all([
    sampled("ModelRef", modelRef, codecRoundTrip(ModelRef)),
    sampled("SeatSpec", seatSpec, codecRoundTrip(SeatSpecSchema)),
    sampled("PanelSeat", seat, codecRoundTrip(PanelSeat)),
    sampled("RepoPath", repoPath, codecRoundTrip(RepoPath)),
    sampled("LineRef", lineRef, codecRoundTrip(LineRef)),
    sampled("Window", window, codecRoundTrip(Window)),
    sampled("ShipStep", shipStep, codecRoundTrip(StepFromStored)),
    sampled(
      "SealInput.panel_models",
      panelRequest,
      codecRoundTrip(SealInputSchema)
    ),
  ]);

  assert.ok(results.every((result) => result.runs === runs));
});

test("reachable Review inputs and populated Binding START use correlated producer values", async () => {
  const start = bindingMachine.schemas?.events?.START;
  const review = reviewMachine.schemas?.input;

  assert.ok(Schema.isSchema(start));
  assert.ok(Schema.isSchema(review));

  const decodeStart = Schema.decodeUnknownSync(Schema.toType(start));
  const decodeReview = Schema.decodeUnknownSync(Schema.toType(review));

  const binding = await sampled(
    "Binding START with models",
    bindingStart,
    ({ event, input }) => {
      assert.equal(event.actor.session, input.session);
      assert.ok(event.request.panel_models?.length);
      decodeStart(event);
    }
  );

  const heldOrCapturing = await sampled(
    "Review correlated start",
    reviewStart,
    ({ capture, held }) => {
      assert.equal(held.id, held.seal.id);
      assert.ok(held.version);
      assert.equal(capture.seal, undefined);
      assert.equal(capture.version, undefined);
      decodeReview(capture);
      decodeReview(held);
    }
  );

  assert.equal(binding.runs, runs);
  assert.equal(heldOrCapturing.runs, runs);
});

test("reachable Pump and Station events preserve their producer's identifiers", async () => {
  const events = [pumpMachine, stationMachine].flatMap(
    (machine) => machineSchemaRoots(machine).roots
  );

  const decode = (name: string) => {
    const root = events.find((entry) => entry.name === name);

    assert.ok(root, name);

    return Schema.decodeUnknownSync(Schema.toType(root.schema));
  };

  const pumpInput = decode("pump.input");
  const envelope = decode("pump.events.ENVELOPE");
  const cancel = decode("pump.events.CANCEL");
  const opened = decode("station.events.SUBSCRIBED");
  const item = decode("station.events.ITEM");

  const pump = await sampled("Pump ask and cancel", pumpAsk, (value) => {
    pumpInput(value.input);
    envelope(value.envelope);
    cancel(value.cancel);
    assert.equal(value.input.claim, bindingClaim(value.session));
    assert.equal(value.cancel.id, value.envelope.id);
  });

  const station = await sampled(
    "Station allocated tokens",
    stationSubscription,
    (value) => {
      opened(value.opened);

      for (const [offset, entry] of value.items.entries()) {
        item(entry);
        assert.equal(entry.item, value.opened.item + offset + 1);
      }
    }
  );

  assert.equal(pump.runs, runs);
  assert.equal(station.runs, runs);
});

test("Ship handover retains hook jobs, not the raw command shape the wire rejects", async () => {
  const {
    handover: { schema },
  } = await wireRoots();

  const decode = Schema.decodeUnknownOption(schema);
  const encode = Schema.encodeSync(schema);

  const command = CommandTrigger.make({
    attachments: false,
    command: parseShipCommand("pause"),
  });

  const job = JobSchema.make({
    inquired: false,
    kind: "command",
    label: "pause",
    trigger: command,
  });

  const hook = JobSchema.make({
    inquired: false,
    kind: "hook",
    label: "could not pause ship after moving session",
    trigger: MovedTrigger.make({}),
  });

  const empty = HandoverSchema.make({ inbox: [], kinds: {} });

  const [snapshot] = initialTransition(shipMachine, {
    attaching: false,
    handed: empty,
    owed: false,
    owned: false,
    run: { boot: BootIdSchema.make("boot"), location: '["/work",""]', pid: 1 },
    sessionID: SessionIdSchema.make("ses_handover"),
  });

  const [loading] = transition(shipMachine, snapshot, {
    attachments: command.attachments,
    command: command.command,
    requestId: RequestIdSchema.make("ask-pause"),
    type: "COMMAND",
  });

  const [queued] = transition(shipMachine, loading, {
    requestId: RequestIdSchema.make("host-moved"),
    type: "MOVED",
  });

  const { payload: actual, owesReconcile } = handover(queued);

  assert.equal(owesReconcile, false);
  assert.deepEqual(actual.inbox, [hook]);
  assert.ok(Option.isSome(decode(encode(actual))));
  assert.ok(
    Option.isNone(
      decode(encode(HandoverSchema.make({ inbox: [job], kinds: {} })))
    )
  );
});

test("the epoch codec round-trips every legacy finite edge without projecting through Date", () => {
  const read = Schema.decodeUnknownSync(EpochMillis);
  const write = Schema.encodeSync(EpochMillis);
  const tryRead = Schema.decodeUnknownOption(EpochMillis);

  for (const text of epochs) {
    const value = Number(text);
    assert.ok(Object.is(read(value), value), `decode ${text}`);
    assert.ok(Object.is(write(read(value)), value), `encode ${text}`);
  }

  for (const invalid of [null, false, "0", Number.NaN, Infinity, -Infinity]) {
    assert.ok(Option.isNone(tryRead(invalid)));
  }
});

test("stored epoch fields accept exact finite numbers including raw negative zero", async () => {
  const decodeJson = Schema.decodeSync(
    Schema.fromJsonString(Schema.JsonObject)
  );

  const readShip = Schema.decodeUnknownSync(ShipState);
  const tryShip = Schema.decodeUnknownOption(ShipState);
  const { lease } = await wireRoots();
  const leaseSchema = lease.schema;
  const readLease = Schema.decodeSync(leaseSchema);
  const tryLease = Schema.decodeOption(leaseSchema);
  const writeLease = Schema.encodeSync(leaseSchema);

  const acquiredAt = Schema.decodeUnknownSync(
    Schema.Struct({ acquiredAt: Schema.Finite })
  );

  const readText = Schema.decodeUnknownSync(Schema.String);

  const fixture = readFileSync(
    new URL("stored/ship.json", import.meta.url),
    "utf-8"
  );

  const raw = decodeJson(fixture);
  const session = SessionIdSchema.make("ses_epoch");

  for (const text of finiteEpochText) {
    const value = Number(text);

    const ship = readShip({
      ...raw,
      ...decodeJson(
        `{"startedAt":${text},"wokeAt":${text},"inbox":{"id":"msg_epoch","deliveredAt":${text}},"awaiting":{"${session}":${text}}}`
      ),
    });

    const holder = readLease(
      `{"acquiredAt":${text},"host":"host","pid":1,"token":"token"}`
    );

    const shipWritten = readShip(decodeJson(shipWriter(ship)));
    const leaseWritten = readText(writeLease(holder));
    const canonical = value === 0 ? 0 : value;

    assert.ok(
      Object.is(acquiredAt(holder).acquiredAt, value),
      `lease acquiredAt: ${text}`
    );
    assert.ok(Object.is(ship.startedAt, value), `ship startedAt: ${text}`);
    assert.ok(Object.is(ship.wokeAt, value), `ship wokeAt: ${text}`);
    assert.ok(
      Object.is(ship.inbox?.deliveredAt, value),
      `ship inbox deliveredAt: ${text}`
    );
    assert.ok(
      Object.is(ship.awaiting?.[session], value),
      `ship awaiting: ${text}`
    );
    assert.ok(Object.is(shipWritten.startedAt, canonical));
    assert.ok(Object.is(shipWritten.wokeAt, canonical));
    assert.ok(Object.is(shipWritten.inbox?.deliveredAt, canonical));
    assert.ok(Object.is(shipWritten.awaiting?.[session], canonical));
    assert.ok(Object.is(decodeJson(leaseWritten).acquiredAt, canonical));
  }

  for (const invalid of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null,
  ]) {
    assert.ok(Option.isNone(tryShip({ ...raw, startedAt: invalid })));
  }

  for (const invalid of ["1e309", "-1e309", "null"]) {
    assert.ok(
      Option.isNone(
        tryLease(
          `{"acquiredAt":${invalid},"host":"host","pid":1,"token":"token"}`
        )
      )
    );
  }
});

test("real wire decoders reject malformed models, settings and reversed windows", async () => {
  const readModel = Schema.decodeUnknownOption(ModelRef);

  const readSettings = Schema.decodeUnknownOption(SettingsJson, {
    onExcessProperty: "error",
  });

  const readSeal = Schema.decodeUnknownOption(SealJson);
  const encodeSeal = Schema.encodeSync(SealJson);

  const decodeJson = Schema.decodeSync(
    Schema.fromJsonString(Schema.JsonObject)
  );

  const badModels = Arbitrary.schema(
    Schema.Literals([
      "model",
      "/model",
      "provider/",
      "provider/model#",
      "p#r/model",
      "p r/model",
      "p/model#x#y",
    ])
  );

  const models = await sampled("invalid ModelRef", badModels, (value) => {
    assert.ok(Option.isNone(readModel(value)), value);
  });

  assert.equal(models.runs, runs);
  assert.ok(Option.isNone(readSettings('{"panel":{"models":[]}}')));
  assert.ok(
    Option.isNone(
      readSettings('{"panel":{"models":[{"model":"provider/model#x"}]}}')
    )
  );
  assert.ok(Option.isNone(readSettings('{"mdoe":"full"}')));

  const reversed = await sampled(
    "inverted seal window",
    reviewStart,
    ({ held }) => {
      const valid = decodeJson(encodeSeal(held.seal));
      const created = Date.parse(String(valid.createdAt));
      const deadline = new Date(created - 1).toISOString();

      assert.ok(
        Option.isNone(readSeal(JSON.stringify({ ...valid, deadline })))
      );
      assert.ok(
        Option.isSome(
          readSeal(JSON.stringify({ ...valid, deadline: valid.createdAt }))
        )
      );
    }
  );

  assert.equal(reversed.runs, runs);
});
