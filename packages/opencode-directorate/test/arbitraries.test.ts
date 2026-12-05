import { test } from "bun:test";
import assert from "node:assert/strict";

import { Arbitrary, Effect, Option, Schema } from "effect";

import {
  ModelRef,
  PanelSeat,
  SeatSpecSchema,
} from "../src/feature/dispatch/seat.ts";
import { SettingsJson } from "../src/feature/settings/file.ts";
import { pumpMachine } from "../src/platform/pump/machine/machine.ts";
import { stationMachine } from "../src/platform/station/machine/machine.ts";
import { EpochMillis } from "../src/platform/stored.ts";
import { BeatOutputSchema } from "../src/records/lease/protocol.ts";
import { SealJson } from "../src/seal/record.ts";
import { LineRef, RepoPath } from "../src/seal/repo-path.ts";
import { bindingMachine } from "../src/workflow/review/binding/machine.ts";
import { SealInputSchema } from "../src/workflow/review/binding/protocol.ts";
import { reviewMachine } from "../src/workflow/review/machine/machine.ts";
import { Window } from "../src/workflow/review/window.ts";
import {
  bindingStart,
  finiteEpochText,
  lineRef,
  machineSchemaRoots,
  modelRef,
  panelRequest,
  pumpAsk,
  repoPath,
  reviewStart,
  seat,
  seatSpec,
  stationSubscription,
  window,
} from "./arbitraries.ts";
import { wireRoots as loadWireRoots } from "./arbitraries/wire.ts";
import { machines, pureMachines } from "./machines/fixtures.ts";
import { check } from "./property.ts";
import { epochs } from "./wire/cases.ts";

const storedRuns = 1000;

// 500 samples per machine schema keep this file within a four-second local budget.
const machineRuns = 500;
const correlatedRuns = 200;
const seed = "directorate-arbitraries-v1";
const size = 4;

const wireRoots = loadWireRoots();

const samples = <A>(
  name: string,
  count: number,
  arbitrary: Arbitrary.Arbitrary<A>,
  observe: (value: A) => void
) => {
  const rootSeed = `${seed}:${name}`;

  return Arbitrary.sampleEffect(arbitrary, {
    count,
    seed: rootSeed,
    size,
  }).pipe(
    Effect.map((values) => {
      assert.equal(values.length, count);

      for (const [index, value] of values.entries()) {
        assert.doesNotThrow(
          () => observe(value),
          `${name}, seed=${rootSeed}, accepted sample ${index + 1}/${count}`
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
      { runs: correlatedRuns, seed: `${seed}:${name}`, size }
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

test("each stored root generates 1,000 re-decodable canonical wire values", async () => {
  await Promise.all(
    Object.entries(wireRoots).map(([name, { arbitrary, schema }]) => {
      const validate = codecRoundTrip(
        Schema.make<Schema.Codec<unknown, unknown>>(schema.ast),
        name === "settings" ? { onExcessProperty: "error" } : undefined
      );

      return Effect.runPromise(samples(name, storedRuns, arbitrary, validate));
    })
  );
});

test("machine and registered logic schemas decode generated values", async () => {
  await Promise.all(
    [...machines, ...pureMachines].map(async ({ machine }) => {
      const roots = machineSchemaRoots(machine);
      const heartbeatOutcomes = new Set<string>();

      await Effect.runPromise(
        Effect.forEach(
          roots,
          ({ name, schema }) => {
            const isHeartbeat = name === "holding.logic.beat.output";

            const decode = Schema.decodeUnknownSync(Schema.toType(schema));
            const arbitrary = Arbitrary.schema(schema);

            return samples(name, machineRuns, arbitrary, (value) => {
              const decoded = decode(value);

              if (isHeartbeat) {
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

      if (machine.id === "holding") {
        assert.deepEqual(heartbeatOutcomes, new Set(["kept", "lost"]));
      }
    })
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
    sampled(
      "SealInput.panel_models",
      panelRequest,
      codecRoundTrip(SealInputSchema)
    ),
  ]);

  assert.ok(results.every((result) => result.runs === correlatedRuns));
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

  assert.equal(binding.runs, correlatedRuns);
  assert.equal(heldOrCapturing.runs, correlatedRuns);
});

test("reachable Pump and Station events preserve their producer's identifiers", async () => {
  const events = [pumpMachine, stationMachine].flatMap(machineSchemaRoots);

  const decode = (name: string) => {
    const root = events.find((entry) => entry.name === name);

    assert.ok(root, name);

    return Schema.decodeUnknownSync(Schema.toType(root.schema));
  };

  const envelope = decode("pump.events.ENVELOPE");
  const cancel = decode("pump.events.CANCEL");
  const opened = decode("station.events.SUBSCRIBED");
  const item = decode("station.events.ITEM");

  const pump = await sampled("Pump ask and cancel", pumpAsk, (value) => {
    envelope(value.envelope);
    cancel(value.cancel);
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

  assert.equal(pump.runs, correlatedRuns);
  assert.equal(station.runs, correlatedRuns);
});

test("the epoch codec round-trips every legacy finite edge without projecting through Date", () => {
  const read = Schema.decodeUnknownSync(EpochMillis);
  const write = Schema.encodeSync(EpochMillis);
  const tryRead = Schema.decodeUnknownOption(EpochMillis);

  for (const text of epochs) {
    const value = Number(text);
    const decoded = tryRead(value);
    assert.ok(Option.isSome(decoded), `accept legacy finite epoch ${text}`);
    assert.ok(Object.is(decoded.value, value), `decode ${text}`);
    assert.ok(Object.is(write(read(value)), value), `encode ${text}`);
  }

  for (const invalid of [null, false, "0", Number.NaN, Infinity, -Infinity]) {
    assert.ok(Option.isNone(tryRead(invalid)));
  }
});

test("stored epoch fields accept exact finite numbers including raw negative zero", () => {
  const decodeJson = Schema.decodeSync(
    Schema.fromJsonString(Schema.JsonObject)
  );

  const { lease } = wireRoots;
  const leaseSchema = lease.schema;
  const readLease = Schema.decodeSync(leaseSchema);
  const tryLease = Schema.decodeOption(leaseSchema);
  const writeLease = Schema.encodeSync(leaseSchema);

  const acquiredAt = Schema.decodeUnknownSync(
    Schema.Struct({ acquiredAt: Schema.Finite })
  );

  const readText = Schema.decodeUnknownSync(Schema.String);

  for (const text of finiteEpochText) {
    const value = Number(text);

    const holder = readLease(
      `{"acquiredAt":${text},"host":"host","pid":1,"token":"token"}`
    );

    const leaseWritten = readText(writeLease(holder));
    const canonical = value === 0 ? 0 : value;

    assert.ok(
      Object.is(acquiredAt(holder).acquiredAt, value),
      `lease acquiredAt: ${text}`
    );
    assert.ok(Object.is(decodeJson(leaseWritten).acquiredAt, canonical));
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

  for (const value of [
    "model",
    "/model",
    "provider/",
    "provider/model#",
    "p#r/model",
    "p r/model",
    "p/model#x#y",
  ]) {
    assert.ok(Option.isNone(readModel(value)), value);
  }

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

  assert.equal(reversed.runs, correlatedRuns);
});
