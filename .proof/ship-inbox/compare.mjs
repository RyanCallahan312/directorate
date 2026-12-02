import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { types } from "node:util";

import { draws, fixtures } from "./fixtures.mjs";

const [old, next, mode = "full"] = process.argv.slice(2);

assert.ok(old && next && old !== next);

const mutation = {
  boundary: [
    "route",
    "noticeQueued(runningShip, id, kind.child)",
    "runningShip",
    "pair-child-durable-only",
  ],
  epoch: [
    "route",
    "ship.inbox.deliveredAt !== undefined",
    "Boolean(ship.inbox.deliveredAt)",
    "repeat-zero-delivered",
  ],
  inquiry: [
    "assessing",
    "deliveredOwn(context, input.ship, input)",
    "deliveredOwn(context, input.ship, { ...input, at: input.at + 1 })",
    "inquiry-hit-no-plan",
  ],
  notice: [
    "route",
    "enqueuedKind ?? (notice ? { child: notice } : undefined)",
    "(notice ? { child: notice } : undefined) ?? enqueuedKind",
    "external-cache-user",
  ],
}[mode];

assert.ok(
  mode === "full" || mode === "smoke" || mutation,
  `unknown mode ${mode}`
);

const count = { full: 10_000, smoke: 4 }[mode] ?? 1;
const pkg = "packages/opencode-directorate";

const source = (root, file) =>
  pathToFileURL(`${root}/${pkg}/src/${file}.ts`).href;

const shipSource = (root, file) => source(root, `workflow/ship/${file}`);
const shipPrefix = (root) => shipSource(root, "").slice(0, -3);
const wire = "directorate.ship-inbox.proof.enter";
let entries;
let exactCache;

const tap = (op, input) =>
  `globalThis[Symbol.for(${JSON.stringify(wire)})](${JSON.stringify(op)}, ${input})`;

const replace = (text, site, change) => {
  assert.equal(
    text.split(site).length,
    2,
    `stale/nonunique source anchor: ${site}`
  );

  return text.replace(site, change);
};

const settledArgs =
  "{ event, owned: context.owned, ship, kinds: context.kinds, queued: context.inbox }";

const enqueued =
  "{ id, kind, runningShip, kinds: context.kinds, queued: context.inbox }";

registerHooks({
  load(url, context, load) {
    const result = load(url, context);
    const root = [old, next].find((side) => url.startsWith(shipPrefix(side)));

    if (!root) {
      return result;
    }

    const relative = url.slice(shipPrefix(root).length, -3);

    if (
      [
        "effect/inquire",
        "effect/checkpointed",
        "effect/classified",
        "effect/committed",
        "host-evidence",
        "storage",
      ].includes(relative)
    ) {
      const text = result.source.toString();

      const expose = {
        "host-evidence": "make as proofEvidence",
        storage: "shipRecordWrites as proofWrites",
      }[relative];

      if (expose) {
        return { ...result, source: `${text}\nexport { ${expose} };\n` };
      }

      return {
        ...result,
        source: `${replace(text, "= createEffectLogic({", "= proofActor({")}
export var proofBody;
function proofActor(config) {
  proofBody = config.effect;
  return createEffectLogic(config);
}
`,
      };
    }

    const file = relative.replace(/^machine\//u, "");

    if (!["machine", "route", "recovery-routing", "assessing"].includes(file)) {
      return result;
    }

    let text = result.source.toString();

    if (root === next && mutation?.[0] === file) {
      text = replace(text, mutation[1], mutation[2]);
    }

    if (file === "machine") {
      // Capture the actual transfer callback, as in the earlier W2-d comparison.
      text = replace(
        text,
        "progress: progressRegion(setup,",
        "progress: proofProgressRegion(setup,"
      );
      text = replace(
        text,
        "export const shipMachine = setup.createMachine({",
        "export const shipMachine = proofMachine({"
      );
      text += `
export { setup as proofSetup };
export var proofTransfer, proofProgress, proofInitial;
function proofMachine(config) {
  proofInitial = config.context;
  return setup.createMachine(config);
}
function proofProgressRegion(setup, transfer) {
  proofTransfer = transfer;
  return proofProgress = progressRegion(setup, transfer);
}
`;
    }

    if (file === "route" && root === old) {
      text = replace(
        text,
        "const ship = context.owned ? context.ship : undefined;\n\n  if (!ship)",
        `const ship = context.owned ? context.ship : undefined;\n  ${tap("Settled", settledArgs)};\n\n  if (!ship)`
      );
      const site = "Enqueued: ({ id, kind }) => {";
      text = replace(
        text,
        site,
        `${site}\n      ${tap("Enqueued", enqueued.replace("runningShip,", "runningShip: localRunningShip,"))};`
      );
    }

    if (file === "route" && root === next) {
      const settleSite = "event: Settled\n) => {";
      text = replace(
        text,
        settleSite,
        `${settleSite}\n  ${tap("Settled", settledArgs)};`
      );
      const enqueueSite = "{ id, kind }: EnqueuedTrigger\n) => {";
      text = replace(
        text,
        enqueueSite,
        `${enqueueSite}\n  ${tap("Enqueued", enqueued)};`
      );
    }

    if (
      (file === "route" && root === next) ||
      (file === "recovery-routing" && root === old)
    ) {
      const site = "ship.plan?.id === id";
      text = replace(
        text,
        site,
        `(${tap("OwnDelivery", "{ at, id, ship, kinds: context.kinds, queued: context.inbox }")}, ${site})`
      );
    }

    return { ...result, source: text };
  },
});

// Retain property presence, null vs undefined, arrays, and schema class names.
// An Error's machine-specific call stack is not part of its disposition.
const exact = (value) => {
  if (value === undefined) {
    return ["undefined"];
  }

  if (Object.is(value, -0)) {
    return ["number", "-0"];
  }

  if (Object(value) !== value) {
    return value;
  }

  if (exactCache.has(value)) {
    return exactCache.get(value);
  }

  const type =
    Object.getPrototypeOf(value)?.constructor?.name ?? "null prototype";

  const keys = Reflect.ownKeys(value)
    .filter((key) => !(value instanceof Error && key === "stack"))
    .toSorted((a, b) => {
      if (String(a) === String(b)) {
        return 0;
      }

      return String(a) < String(b) ? -1 : 1;
    });

  const result = [
    type,
    keys.map((key) => [
      types.isSymbolObject(new Object(key)) ? ["symbol", String(key)] : key,
      exact(value[key]),
    ]),
  ];

  exactCache.set(value, result);

  return result;
};

globalThis[Symbol.for(wire)] = (op, input) => {
  assert.ok(entries, `unexpected callback ${op}`);
  entries.push([op, exact(input)]);
};

const done = (leaf, context, output) =>
  leaf.onDone({ context, event: { output } });

const triggerFor = (op, jobs, command, event) => {
  if (op === "Enqueued") {
    return jobs.EnqueuedTrigger.make(event);
  }

  if (op === "Inquiry") {
    return jobs.CommandTrigger.make({
      attachments: false,
      command: command.parseShipCommand("resume"),
    });
  }

  return jobs.SettledTrigger.make(event);
};

const expectPair = ({ event, kinds, pair }, ship, childWrite, cold) => {
  const {
    child,
    settlement: { at, id },
    type,
  } = pair;

  const complete = type === "complete";
  const remaining = cold ? {} : { msg_unrelated: kinds.msg_unrelated };

  const cacheAfterEnqueue = {
    ...kinds,
    [id]: complete ? kinds[id] : event.kind,
  };

  const expected = {
    adoptedEnqueue: childWrite ? 1 : 0,
    adoptedSettled: childWrite && !cold ? 2 : 1,
    cacheAfterEnqueue,
    cacheAfterSettled: remaining,
    cacheBeforeSettled: cold ? {} : cacheAfterEnqueue,
    deliveredAt: complete ? at : undefined,
    finalCache: remaining,
    noticeAfterEnqueue: childWrite ? child : undefined,
    wake: complete ? ship.wokeAt : undefined,
    writeAwaiting: complete ? ship.awaiting : undefined,
    writeNotices: complete ? ship.notices : undefined,
    writeStatus: complete ? "complete" : "paused",
  };

  if (childWrite) {
    expected.wake = at;
    expected.writeAwaiting = Object.fromEntries(
      Object.entries(ship.awaiting).filter(([key]) => key !== child)
    );
    expected.writeNotices = Object.fromEntries(
      Object.entries(ship.notices ?? {}).filter(([key]) => key !== id)
    );
    expected.writeStatus = "active";
  }

  return expected;
};

const observePair = (
  { afterEnqueue, final, nextLoad, ready, settled },
  id,
  write
) => ({
  adoptedEnqueue: afterEnqueue.version,
  adoptedSettled: final?.version,
  cacheAfterEnqueue: afterEnqueue.kinds,
  cacheAfterSettled: settled.context.kinds,
  cacheBeforeSettled: ready.kinds,
  deliveredAt: write?.inbox?.deliveredAt,
  finalCache: final?.kinds,
  noticeAfterEnqueue: nextLoad.ship.notices?.[id],
  wake: write?.wokeAt,
  writeAwaiting: write?.awaiting,
  writeNotices: write?.notices,
  writeStatus: write?.status,
});

const open = async (root) => {
  const load = (path) => import(shipSource(root, path));

  const [
    machine,
    assessing,
    routing,
    jobs,
    protocol,
    state,
    command,
    inquiry,
    checked,
    classified,
    committed,
    evidence,
    desk,
    storage,
    reply,
    platform,
    recordsModule,
    { Effect, Option },
  ] = await Promise.all([
    load("machine/machine"),
    load("machine/assessing"),
    load("machine/job-routing"),
    load("job"),
    load("protocol"),
    load("state"),
    load("command"),
    load("effect/inquire"),
    load("effect/checkpointed"),
    load("effect/classified"),
    load("effect/committed"),
    load("host-evidence"),
    load("desk"),
    load("storage"),
    import(source(root, "platform/reply-channel")),
    import(source(root, "platform/platform")),
    import(source(root, "records/records")),
    import(
      pathToFileURL(
        createRequire(`${root}/${pkg}/package.json`).resolve("effect")
      ).href
    ),
  ]);

  const transfer = (plan) => ({
    ...plan,
    destination: machine.proofTransfer(plan),
  });

  const leaf = (name) =>
    assessing[`${name}State`](machine.proofSetup, transfer).invoke;

  const leaves = {
    checkpoint: leaf("checkpointing"),
    classifier: leaf("classifying"),
    committing: machine.proofProgress.states.committing.invoke,
    inquiry: leaf("inquiring"),
    load: leaf("loading"),
  };

  let history;
  let calls;
  const location = { directory: "/ship" };
  let stored;

  const host = {
    location,
    storage: {
      get: (key) =>
        Effect.sync(() => {
          assert.equal(key, "ship:ses_ship");

          return stored;
        }),
      set: (key, value) =>
        Effect.sync(() => {
          assert.equal(key, "ship:ses_ship");
          stored = value;
        }),
    },
  };

  const store = storage.shipStorage(host);

  const finish = (plan, writes) => {
    if (plan.decision.intent === "Answer") {
      return machine.proofProgress.states.answering.always(plan.destination)
        .context;
    }

    const input = leaves.committing.input(plan.destination);

    const output = Effect.runSync(
      committed.proofBody({ input }).pipe(
        Effect.provideService(storage.ShipWriter, { commit: writes.writeShip }),
        Effect.provideService(desk.ShipDesk, {
          finish: (job) => {
            assert.equal(job, input.job);

            return Effect.void;
          },
        })
      )
    );

    assert.ok(Option.isSome(output));

    return done(leaves.committing, plan.context, output).context;
  };

  const hostEvidence = Effect.runSync(
    evidence.proofEvidence.pipe(
      Effect.provideService(platform.Host, {
        location,
        session: {
          context: (query) =>
            Effect.sync(() => {
              calls.push(query);

              return history;
            }),
        },
      }),
      Effect.provideService(platform.GitCommands, {}),
      Effect.provideService(recordsModule.Records, {})
    )
  );

  const bodies = { checkpoint: checked, classifier: classified, inquiry };

  const invoke = (name, plan, records, unavailable, context = plan.context) => {
    const actor = leaves[name];
    const input = actor.input(plan.destination);
    history = records;
    calls = [];

    const output = Effect.runSync(
      bodies[name].proofBody({ input }).pipe(
        Effect.provideService(evidence.ShipEvidence, hostEvidence),
        Effect.provideService(desk.ShipDesk, {
          answerOnFailure: (job, read) => {
            assert.equal(job, input.job);

            return unavailable
              ? Effect.succeed(Option.none())
              : Effect.asSome(read);
          },
        })
      )
    );

    assert.deepEqual(
      calls,
      unavailable ? [] : [{ sessionID: input.sessionID }],
      `exact history read: ${name}`
    );
    globalThis[Symbol.for(wire)](name, { calls, context, output, records });

    return { output, result: done(actor, context, output) };
  };

  return (fixture, sample) => {
    const [op, name] = fixture;
    const f = draws(fixture, sample);

    const run = {
      boot: "proof-boot",
      location: platform.hostLocationKey(location),
      pid: 1,
    };

    const ship =
      f.ship &&
      state.ShipState.make({
        ...run,
        chain: [],
        id: "0a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
        reason: "ship reason",
        request: "",
        reviewsAtResume: 0,
        rounds: 0,
        startedAt: -100_000,
        step: state.ReviewStep.make({}),
        ...f.ship,
        location: platform.hostLocationKey({ directory: f.ship.location }),
      });

    const requestId = reply.RequestIdSchema.make("proof-request");

    const trigger = triggerFor(op, jobs, command, f.event);

    const context = {
      accepted: undefined,
      attachPending: false,
      cancelled: undefined,
      due: { reconcile: false },
      inbox: [],
      kinds: f.kinds,
      owned: !f.owned,
      renders: [],
      rulings: [],
      run,
      sessionID: "ses_ship",
      ship: undefined,
      version: f.pair ? 0 : 8,
      work: protocol.HeldWorkSchema.cases.Idle.make({}),
      yielding: false,
    };

    let queued = routing.queue(
      context,
      requestId,
      op === "Inquiry" ? "command" : "hook",
      name,
      trigger
    ).context;

    if (f.deleting) {
      queued = routing.queue(
        queued,
        reply.RequestIdSchema.make("delete"),
        "hook",
        "delete",
        jobs.DeletedTrigger.make({})
      ).context;
    }

    const held = routing.takeInboxOrReconcile(queued);
    const owned = !!ship && store.owns(ship);
    assert.equal(owned, f.owned);

    const loaded = {
      attaching: undefined,
      now: f.now,
      owned,
      session: f.session,
      ship,
    };

    entries = [];
    exactCache = new WeakMap();
    const first = done(leaves.load, held, Option.some(loaded));
    const result = { first };

    const want = (plan, intent) =>
      assert.equal(plan.decision.intent, intent, `intermediate: ${name}`);

    const continueRoute = () => {
      if (op === "Inquiry") {
        want(first, "ProbeOwnInput");
        result.inquiry = invoke("inquiry", first, f.records, f.unavailable);
        assert.deepEqual(
          result.inquiry.output.value,
          f.unavailable ? Option.none() : Option.some(f.inquiryHit)
        );
      }

      const alive = result.inquiry?.result ?? first;

      if (f.checkpoint) {
        want(alive, "CheckCheckpoint");

        const atDone = f.lateDelete
          ? routing.queue(
              alive.context,
              reply.RequestIdSchema.make("late-delete"),
              "hook",
              "delete",
              jobs.DeletedTrigger.make({})
            ).context
          : alive.context;

        result.checkpoint = invoke(
          "checkpoint",
          alive,
          f.checkpoint.records,
          f.checkpoint.unavailable,
          atDone
        );
        assert.deepEqual(
          result.checkpoint.output.value,
          f.checkpoint.unavailable
            ? Option.none()
            : Option.some(f.checkpoint.hidden)
        );
      }

      if (f.classifier) {
        want(first, "ClassifyDelivery");
        result.classifier = invoke(
          "classifier",
          first,
          f.classifier.records,
          f.classifier.unavailable
        );
        assert.deepEqual(
          result.classifier.output.value,
          f.classifier.unavailable
            ? Option.none()
            : Option.some(f.classifier.kind)
        );
      }

      if (f.repeat) {
        want(first, "CommitWrite");
        // The second event starts a fresh held hook on the actual first proposed write.
        const { write } = first.decision.input;

        const after = routing.applyCommitted(first.context, {
          owned: true,
          ship: write,
          version: 9,
        });

        const again = routing.queue(
          after,
          requestId,
          "hook",
          "repeat",
          jobs.SettledTrigger.make(f.repeat)
        ).context;

        result.repeat = done(
          leaves.load,
          routing.takeInboxOrReconcile(again),
          Option.some({ ...loaded, ship: write })
        );
      }
    };

    continueRoute();

    const comparePair = () => {
      const { type, settlement, readAt } = f.pair;
      const childWrite = type.startsWith("child-");
      const cold = type === "child-durable-only";
      want(first, childWrite ? "CommitWrite" : "Answer");
      stored = state.toStored(ship);
      const writes = storage.proofWrites(host, store);
      const afterEnqueue = finish(first, writes);
      const read = () => Effect.runSync(store.load(context.sessionID));
      const nextLoad = { ...loaded, ...read(), now: readAt };

      const ready = cold
        ? machine.proofInitial({
            input: {
              attaching: false,
              handed: protocol.HandoverSchema.make({ inbox: [], kinds: {} }),
              owed: false,
              owned: nextLoad.owned,
              run,
              sessionID: context.sessionID,
              ship: nextLoad.ship,
            },
          })
        : afterEnqueue;

      // A cold writer starts with the fresh context and no carryover. This is
      // not a normal graceful handover (which preserves the classifier cache).
      const again = routing.queue(
        ready,
        reply.RequestIdSchema.make("settle-request"),
        "hook",
        "settle the enqueued input",
        jobs.SettledTrigger.make(settlement)
      ).context;

      const settled = done(
        leaves.load,
        routing.takeInboxOrReconcile(again),
        Option.some(nextLoad)
      );

      const write = settled.decision.input?.write;

      const final =
        write &&
        finish(settled, cold ? storage.proofWrites(host, store) : writes);

      const paired = { afterEnqueue, final, nextLoad, ready, settled };
      const observed = observePair(paired, settlement.id, write);
      const expected = expectPair(f, ship, childWrite, cold);

      if (mode === "boundary" && root === next) {
        assert.deepEqual(
          observed.cacheAfterEnqueue,
          expected.cacheAfterEnqueue
        );
        assert.deepEqual(observed.cacheBeforeSettled, {});
        assert.equal(observed.noticeAfterEnqueue, undefined);
        assert.equal(settled.decision.intent, "ClassifyDelivery");
        assert.equal(final, undefined);
      } else {
        assert.deepEqual(
          observed,
          expected,
          `${name}: cache, durable notice, and write/adoption`
        );
        assert.deepEqual(final.ship, write);
        assert.deepEqual(read().ship, write);
      }

      result.pair = {
        ...paired,
        durable: read(),
      };

      return observed;
    };

    const boundary = f.pair ? comparePair() : undefined;

    const trace = entries;
    entries = undefined;

    const stages = [
      first,
      result.inquiry?.result,
      result.checkpoint?.result,
      result.classifier?.result,
      result.repeat,
      result.pair?.settled,
    ].filter(Boolean);

    const last = stages.at(-1)?.decision.input?.write;

    return {
      boundary,
      discriminator: last && {
        deliveredAt: last.inbox?.deliveredAt,
        status: last.status,
        wokeAt: last.wokeAt,
      },
      intents: stages.map(({ decision }) => decision.intent),
      result: exact({ held, loaded, ...result }),
      trace,
    };
  };
};

const hash = () => createHash("sha256");

const append = (digest, record) =>
  digest.update(JSON.stringify(record)).update("\n");

const [base, candidate] = await Promise.all([open(old), open(next)]);
const suites = fixtures.filter((f) => !mutation || f[1] === mutation[3]);

assert.ok(suites.length);

const operations = new Map();

for (const [op, name, expected, expectedIntents, config] of suites) {
  const fixture = [op, name, expected, expectedIntents, config];

  const both = [base, candidate].map(() => ({
    in: hash(),
    out: hash(),
    perOperation: new Map(),
  }));

  for (let i = 0; i < count; i += 1) {
    const [before, after] = [base, candidate].map((side) => side(fixture, i));

    if (mutation) {
      assert.notDeepEqual(
        after.result,
        before.result,
        `${mode} escaped at ${name}`
      );
      assert.deepEqual(before.intents, expectedIntents);

      if (mode === "epoch") {
        assert.deepEqual(
          after.trace.map(([key]) => key),
          ["Settled", "OwnDelivery"]
        );
        assert.deepEqual(after.intents, ["CommitWrite"]);
        assert.notEqual(after.discriminator.deliveredAt, 0);
      } else if (mode === "boundary") {
        assert.deepEqual(
          after.trace.map(([key]) => key),
          expected
        );
        assert.deepEqual(after.intents, ["CommitWrite", "ClassifyDelivery"]);
        assert.deepEqual(
          after.boundary.cacheAfterEnqueue,
          before.boundary.cacheAfterEnqueue
        );
        assert.match(before.boundary.noticeAfterEnqueue, /^ses_/u);
        assert.ok(Number.isFinite(before.boundary.wake));
        assert.equal(after.boundary.wake, undefined);
      } else {
        assert.deepEqual(
          after.trace.map(([key]) => key),
          expected
        );
        assert.deepEqual(after.intents, expectedIntents);

        if (mode === "notice") {
          assert.deepEqual(
            [before.discriminator.status, after.discriminator.status],
            ["paused", "active"]
          );
          assert.ok(Number.isFinite(after.discriminator.wokeAt));
        } else {
          assert.equal(
            after.discriminator.deliveredAt,
            before.discriminator.deliveredAt + 1
          );
        }
      }

      console.log(
        JSON.stringify({ after, before, fixture: name, i, negative: mode })
      );
      assert.deepEqual(
        after.result,
        before.result,
        `W2_SHIP_INBOX_DISCRIMINATOR:${mode}:${name}`
      );
    }

    assert.deepEqual(
      after.result,
      before.result,
      `${name}: full disposition ${i}`
    );
    assert.deepEqual(
      after.trace,
      before.trace,
      `${name}: actual operation schedule ${i}`
    );

    for (const [index, sample] of [before, after].entries()) {
      const side = both[index];
      assert.deepEqual(
        sample.intents,
        expectedIntents,
        `${name}: effective intent schedule ${i}`
      );
      assert.deepEqual(
        sample.trace.map(([key]) => key),
        expected,
        `${name}: reachability ${i}`
      );
      append(side.in, sample.trace);
      append(side.out, sample.result);

      for (const [key, input] of sample.trace) {
        const coordinate = side.perOperation.get(key) ?? {
          distinct: new Set(),
          input: hash(),
        };

        const value = JSON.stringify(input);
        coordinate.distinct.add(hash().update(value).digest("hex"));
        coordinate.input.update(value).update("\n");
        side.perOperation.set(key, coordinate);
      }
    }
  }

  if (mutation) {
    continue;
  }

  const report = both.map(({ in: input, out, perOperation }) => ({
    input: input.digest("hex"),
    operations: Object.fromEntries(
      [...perOperation].map(([key, sample]) => {
        const entriesPerDraw = expected.filter((item) => item === key).length;
        assert.equal(
          sample.distinct.size,
          count * entriesPerDraw,
          `${name}: ${key} distinct actual inputs`
        );

        return [
          key,
          { entered: sample.distinct.size, input: sample.input.digest("hex") },
        ];
      })
    ),
    output: out.digest("hex"),
  }));

  assert.deepEqual(report[0], report[1]);

  for (const [key, operation] of Object.entries(report[0].operations)) {
    const totals = operations.get(key) ?? {
      entered: 0,
      input: hash(),
      schedule: hash(),
    };

    totals.entered += operation.entered;
    append(totals.input, [name, operation.input]);
    append(totals.schedule, [name, expected, count, expectedIntents]);
    operations.set(key, totals);
  }

  console.log(
    JSON.stringify({
      count,
      expected,
      fixture: name,
      mode,
      seed: "W2/ship-live-inbox/v1:0x37d54bc1",
      ...report[0],
    })
  );
}

if (!mutation) {
  console.log(
    JSON.stringify({
      mode,
      operations: Object.fromEntries(
        [...operations].map(([key, stat]) => [
          key,
          {
            enteredEachSide: stat.entered,
            input: stat.input.digest("hex"),
            schedule: stat.schedule.digest("hex"),
          },
        ])
      ),
    })
  );
}
