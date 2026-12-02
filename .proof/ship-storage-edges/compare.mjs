import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [prior, joined, mode = "full"] = process.argv.slice(2);

assert.ok(prior && joined && path.resolve(prior) !== path.resolve(joined));

assert.ok(["full", "negative", "smoke"].includes(mode));

const [oldRoot, nextRoot] = [prior, joined].map(
  (root) =>
    pathToFileURL(`${path.resolve(root)}/packages/opencode-directorate/src/`)
      .href
);

const pkg = "packages/opencode-directorate";
const wire = "directorate.ship-storage-edges.enter";
const pages = "Effect.flatMap(";
const owner = "isShipRunning(snapshot) && storage.owns(snapshot)";
const lookup = "store.find(seal).pipe";

const render =
  "const current = yield* storage.peek(sessionID);\n      const { plan } = base;";

const replySite =
  "onSome: ({ applied: storedPlanRendered, committed: written }) =>";

const negatives = {
  boot: ["office/recovery", owner, "isShipRunning(snapshot)"],
  gap: [
    "office/recovery",
    "...(yield* localShips)",
    "...(yield* localShips).slice(0, 1)",
  ],
  render: [
    "storage",
    "current.plan?.id !== plan.id",
    "current.plan === undefined",
  ],
  repair: [
    "machine/reconciling",
    "if (Option.isNone(resolvedStamp)) {",
    "if (Option.isNone(resolvedStamp) || Option.isNone(resolvedStamp.value)) {",
  ],
  reply: ["effect/render-committed", "storedPlanRendered &&", "true &&"],
  stamp: [
    "effect/stamp",
    "return Effect.succeedSome<ShipId | undefined>(found.ship);",
    "return Effect.succeed(Option.none<ShipId | undefined>());",
  ],
};

let record;

globalThis[Symbol.for(wire)] = (name, input) => record(name, input);

const tap = (name, input) =>
  `globalThis[Symbol.for(${JSON.stringify(wire)})](${JSON.stringify(name)}, ${input})`;

const replace = (text, before, after) => {
  assert.equal(
    text.split(before).length,
    2,
    `stale/nonunique anchor: ${before}`
  );

  return text.replace(before, () => after);
};

const captureRepair = (text, joinedSide) => {
  const value = joinedSide ? "resolvedStamp" : "value";
  const declaration = `const { input, ${joinedSide ? "value: resolvedStamp" : "value"} } = event.output;`;

  const suffix = joinedSide
    ? ""
    : "\n\n        if (Option.isNone(value)) {\n          return transfer(restored({ ...context, attachPending: true }));";

  return replace(
    text,
    `${declaration}${suffix}`,
    `${declaration}\n        ${tap("repair done", `{ context, input, resolvedStamp: ${value} }`)};${suffix}`
  );
};

registerHooks({
  load(url, context, defaultLoad) {
    const result = defaultLoad(url, context);
    const file = new URL(url);

    const root = [oldRoot, nextRoot].find((side) =>
      file.href.startsWith(`${side}workflow/ship/`)
    );

    if (!root) {
      return result;
    }

    const relative = file.href
      .slice(root.length + "workflow/ship/".length)
      .split("?")[0]
      .slice(0, -3);

    if (
      ![
        "office/recovery",
        "effect/stamp",
        "storage",
        "effect/render-committed",
        "effect/repaired",
        "machine/machine",
        "machine/reconciling",
      ].includes(relative)
    ) {
      return result;
    }

    const joinedSide = root === nextRoot;
    const mutation = negatives[file.searchParams.get("inverse")];
    let text = result.source.toString();

    if (joinedSide && mutation?.[0] === relative) {
      text = replace(text, mutation[1], mutation[2]);
    }

    if (relative === "office/recovery") {
      text = replace(
        text,
        `${pages}(${joinedSide ? "{ next, ships }" : "page"}) => {`,
        `${pages}(${joinedSide ? "{ next, ships }" : "page"}) => {\n      ${tap("page", joinedSide ? "{ after, next, ships }" : "{ after, next: page.next, ships: page.ships }")};`
      );
    } else if (relative === "effect/stamp") {
      text = replace(
        text,
        lookup,
        `(${tap("fallback", "seal")}, store.find(seal)).pipe`
      );
      const present = "if (found === undefined) {";
      text = replace(
        text,
        present,
        `${tap("found", "found")};\n                ${present}`
      );

      const known = joinedSide
        ? "if (found.ship === undefined) {"
        : "const storedStampStillUnknown = found.ship === undefined;";

      text = replace(
        text,
        known,
        `${tap("present record", "{ seal, ship, found }")};\n                ${known}`
      );
    } else if (relative === "storage") {
      text = replace(
        text,
        render,
        `${tap("render", "{ sessionID, base, render }")};\n      ${render}`
      );
    } else if (relative === "machine/machine") {
      text += "\nexport { setup as proofSetup };\n";
    } else if (relative === "machine/reconciling") {
      text = captureRepair(text, joinedSide);
    } else {
      text = `${replace(text, "= createEffectLogic({", "= proofActor({")}
export var proofBody;
function proofActor(config) {
  proofBody = config.effect;
  return createEffectLogic(config);
}
`;

      if (relative === "effect/render-committed") {
        const site = joinedSide
          ? replySite
          : "onSome: ({ applied, committed: written }) =>";

        text = replace(
          text,
          `${site}\n                renders`,
          `${site}\n                (${tap("reply", `{ input, applied: ${joinedSide ? "storedPlanRendered" : "applied"}, written }`)}, renders`
        );
        text = replace(
          text,
          ".pipe(Effect.as(Option.fromNullishOr(written))),",
          ".pipe(Effect.as(Option.fromNullishOr(written)))),"
        );
      }
    }

    return { ...result, source: text };
  },
  resolve(specifier, context, defaultResolve) {
    // A fresh joined graph per inverse; each actually imports the modified line.
    const parent = context.parentURL && new URL(context.parentURL);
    const result = defaultResolve(specifier, context);

    if (parent?.search && result.url.startsWith(nextRoot)) {
      return { ...result, url: `${result.url}${parent.search}` };
    }

    return result;
  },
});

// Keep complete domain values, including absent vs undefined; omit runtime stack frames.
const exact = (value, option) => {
  if (value === undefined) {
    return ["undefined"];
  }

  if (Object(value) !== value) {
    return value;
  }

  if (option.isOption(value)) {
    return option.isNone(value)
      ? ["None"]
      : ["Some", exact(value.value, option)];
  }

  if (Array.isArray(value)) {
    return value.map((item) => exact(item, option));
  }

  return [
    Object.getPrototypeOf(value)?.constructor?.name,
    Reflect.ownKeys(value)
      .filter((key) => !(value instanceof Error && key === "stack"))
      .toSorted((a, b) => String(a).localeCompare(String(b)))
      .map((key) => [String(key), exact(value[key], option)]),
  ];
};

const seed = 0x54_ab_12_0f;

// Odd multiplier permutes the 32-bit key space, giving distinct cases per operation.
const draw = (i) =>
  ((seed + i * 265_443_577) % 4_294_967_296).toString(16).padStart(8, "0");

const location = { directory: "/storage-edges" };
const hostWith = (methods) => ({ location, storage: methods });
const shipId = (key) => `1a2b3c4d-${key.slice(0, 4)}-4abc-8def-${key}9876`;

const sealId = (i) =>
  `directorate-20261101123456-${i.toString(16).padStart(6, "0")}`;

const open = async (directory, root, variant = "") => {
  const from = (name) => import(`${root}${name}.ts${variant}`);

  const require = createRequire(
    `${path.resolve(directory)}/${pkg}/package.json`
  );

  const dependency = (name) =>
    import(pathToFileURL(require.resolve(name)).href);

  const [
    {
      Cause,
      Deferred,
      Effect,
      Exit,
      Fiber,
      Layer,
      Logger,
      Option,
      Predicate,
      Scope,
      Stream,
    },
    { TestClock },
    platform,
    storage,
    state,
    recovery,
    desk,
    stamp,
    rendering,
    repairing,
    records,
    seal,
    channels,
    jobs,
    machine,
    protocol,
    reconciling,
  ] = await Promise.all([
    dependency("effect"),
    dependency("effect/testing"),
    from("platform/platform"),
    from("workflow/ship/storage"),
    from("workflow/ship/state"),
    from("workflow/ship/office/recovery"),
    from("workflow/ship/desk"),
    from("workflow/ship/effect/stamp"),
    from("workflow/ship/effect/render-committed"),
    from("workflow/ship/effect/repaired"),
    from("records/records"),
    from("seal/seal"),
    from("platform/reply-channel"),
    from("workflow/ship/job"),
    from("workflow/ship/machine/machine"),
    from("workflow/ship/protocol"),
    from("workflow/ship/machine/reconciling"),
  ]);

  const snapshot = (key, extra = {}) =>
    state.ShipState.make({
      boot: "storage-proof",
      chain: [],
      id: shipId(key),
      location: platform.hostLocationKey(location),
      pid: 1,
      reason: key,
      request: `request-${key}`,
      reviewsAtResume: 0,
      rounds: 0,
      startedAt: 0,
      status: "active",
      ...extra,
    });

  const why = (reason) => {
    if (Cause.isFailReason(reason)) {
      return ["fail", reason.error];
    }

    if (Cause.isDieReason(reason)) {
      return ["die", reason.defect];
    }

    return ["interrupt"];
  };

  const outcome = (exit) =>
    Exit.isSuccess(exit)
      ? ["success", exit.value]
      : ["failure", exit.cause.reasons.map(why)];

  const observe = (name, input, result) =>
    Effect.sync(() => {
      record(name, input);

      return result;
    });

  const fault = (label) => Effect.fail(new Error(label));

  const forkNow = (effect) =>
    Effect.forkChild(effect, { startImmediately: true });

  const finish = (fiber) => Fiber.await(fiber).pipe(Effect.map(outcome));

  const room = (scope) => ({
    beforeClose: () => Effect.void,
    channel: (deadline) => Effect.sync(() => channels.channelOf(deadline)),
    detach: (effect) => Effect.forkIn(effect, scope),
  });

  const withDesk = (effect, scope) => {
    const mail = Layer.succeed(platform.Mailroom, room(scope));

    const provided = Layer.effect(
      desk.ShipReplies,
      desk.ShipReplies.pipe(
        Effect.map((replies) => ({
          ...replies,
          ...Object.fromEntries(
            Object.entries(replies).map(([name, channel]) => [
              name,
              {
                ...channel,
                reply: (id, exit) =>
                  channel
                    .reply(id, exit)
                    .pipe(
                      Effect.tap((sent) =>
                        observe("channel", [name, id, outcome(exit), sent])
                      )
                    ),
              },
            ])
          ),
        }))
      )
    ).pipe(Layer.provide(Layer.provide(desk.ShipReplies.layer, mail)));

    return effect.pipe(
      Effect.provide(Layer.provideMerge(desk.ShipDesk.layer, provided)),
      Effect.provide(mail)
    );
  };

  const recover = (op, key, lane) =>
    Effect.gen(function* recoverSessions() {
      const id = (kind) => `ses_${key}_${kind}`;

      const entry = (kind, extra) => ({
        key: `ship:${id(kind)}`,
        value: state.toStored(snapshot(key, extra)),
      });

      const local = [entry("first"), entry("waiting", { status: "waiting" })];

      const page2 = [
        entry("second"),
        entry("foreign", { location: "elsewhere" }),
        entry("pause", { status: "paused" }),
        entry("complete", { status: "complete" }),
        { key: `ship:${id("bad")}`, value: { status: "active" } },
        { ...entry("wrong-id"), key: "ship:invalid" },
      ];

      if (lane === 5) {
        page2.push(
          ...Array.from({ length: platform.IO_CONCURRENCY }, (_, i) =>
            entry(`batch${i}`)
          )
        );
      }

      const cursor = `opaque:${key}`;
      const entered = yield* Deferred.make();
      const release = yield* Deferred.make();
      const batchReady = yield* Deferred.make();
      const batchRelease = yield* Deferred.make();
      let inFlight = 0;

      const hold = Effect.suspend(() => {
        if (lane !== 5) {
          return Effect.void;
        }

        inFlight += 1;
        record("recovery in flight", inFlight);

        const signal =
          inFlight === platform.IO_CONCURRENCY
            ? Deferred.succeed(batchReady, true)
            : Effect.void;

        return signal.pipe(
          Effect.andThen(Deferred.await(batchRelease)),
          Effect.ensuring(
            Effect.sync(() => {
              inFlight -= 1;
            })
          )
        );
      });

      const storageService = storage.shipStorage(
        hostWith({
          scan: (query) =>
            observe("scan", query).pipe(
              Effect.andThen(
                query.after
                  ? Deferred.succeed(entered, true).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(
                        lane === 2
                          ? fault("scan unavailable")
                          : Effect.succeed({
                              entries: lane === 1 ? [] : page2,
                              next: "",
                            })
                      )
                    )
                  : Effect.succeed({
                      entries: lane === 1 ? [] : local,
                      next: cursor,
                    })
              ),
              Effect.tap((page) => observe("scan returned", [query, page])),
              Effect.tapError((failure) =>
                observe("scan failed", [query, failure])
              )
            ),
        })
      );

      const refusal = new platform.MailroomClosed({ key: id("second") });

      const adopting = new Map([
        [id(lane === 3 ? "second" : ""), Effect.fail(refusal)],
        [id(lane === 4 ? "waiting" : ""), fault("observe unavailable")],
      ]);

      const telling = new Map([
        [id(lane === 3 ? "live" : ""), Effect.fail(refusal)],
        [id(lane === 4 ? "waiting" : ""), fault("tell unavailable")],
      ]);

      const liveKeys = [id("second"), id("live"), id("skip")];

      const actors = {
        direct: (session, event) =>
          observe("direct", [session, event], session === id("first")),
        keys: observe("keys", liveKeys, liveKeys),
        observe: (session) =>
          Stream.fromIterableEffect(
            observe("observe", session).pipe(
              Effect.andThen(hold),
              Effect.andThen(adopting.get(session) ?? Effect.succeed([true]))
            )
          ).pipe(Stream.onEnd(observe("unexpected extra snapshot", session))),
        tell: (session, event) =>
          observe("tell", [session, event]).pipe(
            Effect.andThen(telling.get(session) ?? Effect.void)
          ),
      };

      const scope = yield* Scope.Scope;
      const detached = [];

      const selected = recovery.shipRecovery(
        {
          actors,
          wanted: (session) =>
            observe("wanted", session, session !== id("skip")).pipe(
              Effect.tap(() => hold)
            ),
        },
        {
          ...storageService,
          owns: (ship) => {
            const owned = storageService.owns(ship);
            record("ownership", [ship, owned]);

            return owned;
          },
        },
        { oweReconcile: (claim) => observe("owe", claim) },
        {
          detach: (effect) =>
            observe("detach", key).pipe(
              Effect.andThen(Effect.forkIn(effect, scope)),
              Effect.tap((fiber) => Effect.sync(() => detached.push(fiber)))
            ),
        }
      );

      const running = yield* forkNow(
        op === "boot" ? selected.bootRunning : selected.gap
      );

      yield* Deferred.await(entered);
      record("release page 2", cursor);
      yield* Deferred.succeed(release, true);

      if (lane === 5) {
        yield* Deferred.await(batchReady);
        record("release recovery cohort", inFlight);
        yield* Deferred.succeed(batchRelease, true);
      }

      const result = yield* finish(running);
      const posts = [];

      for (const fiber of detached) {
        posts.push(yield* finish(fiber));
      }

      return [result, posts];
    });

  const repair = (i, key, lane) =>
    Effect.gen(function* repairStamp() {
      const scope = yield* Scope.Scope;
      const asked = yield* Deferred.make();
      const ready = yield* Deferred.make();
      const release = yield* Deferred.make();
      const lookupStarted = yield* Deferred.make();
      const replyRelease = yield* Deferred.make();
      const sealKey = sealId(i);
      const own = shipId(key);
      const foreign = shipId(draw(i + 20_000));

      const input = protocol.InvokeInputs.repaired.make({
        job: jobs.JobSchema.make({
          inquired: false,
          kind: lane === 3 ? "event" : "command",
          label: `repair ${key}`,
          requestId: `repair:${key}`,
          trigger: jobs.ReconcileTrigger.make({}),
        }),
        seal: sealKey,
        sessionID: `ses_${key}`,
        ship: lane === 6 ? undefined : own,
      });

      const lateAsk = Effect.gen(function* lateAsk() {
        yield* Effect.forkIn(
          Deferred.await(replyRelease).pipe(
            Effect.andThen(observe("late ask reply", own)),
            Effect.andThen(Deferred.succeed(ready, own))
          ),
          scope
        );
        yield* Deferred.succeed(asked, true);

        return yield* Deferred.await(ready).pipe(
          Effect.onInterrupt(() => observe("ask interrupted", sealKey))
        );
      });

      const asks = new Map([
        [5, lateAsk],
        [7, Effect.succeed(own)],
        [8, lateAsk],
      ]);

      const finds = new Map([
        [2, Effect.succeed()],
        [3, Effect.succeed({ ship: undefined })],
        [4, Effect.succeed({ ship: own })],
        [
          5,
          Deferred.succeed(lookupStarted, true).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ ship: foreign })
          ),
        ],
        [9, fault("lookup unavailable")],
      ]);

      const stampLayer = Layer.provide(
        stamp.ShipStamp.layer,
        Layer.mergeAll(
          Layer.succeed(seal.ReviewDoor, {
            mutate: (id, operation) =>
              observe("ask", [id, operation]).pipe(
                Effect.andThen(asks.get(lane) ?? fault("review unanswered"))
              ),
          }),
          Layer.succeed(records.Records, {
            find: (id) =>
              observe("find", id).pipe(
                Effect.andThen(
                  finds.get(lane) ?? Effect.succeed({ ship: foreign })
                )
              ),
          })
        )
      );

      const effect = Effect.gen(function* effect() {
        const { commands, events } = yield* desk.ShipReplies;
        const channel = lane === 3 ? events : commands;
        const pending = yield* channel.open(input.job.requestId);
        const fiber = yield* forkNow(repairing.proofBody({ input }));

        if (lane === 5 || lane === 8) {
          yield* Deferred.await(asked);

          if (lane === 5) {
            yield* TestClock.adjust("29 seconds");
            record(
              "before stamp deadline",
              yield* Deferred.isDone(lookupStarted)
            );
            yield* TestClock.adjust("1 second");
            yield* Deferred.await(lookupStarted);
            record("past stamp deadline", sealKey);
            yield* Deferred.succeed(replyRelease, true);
            yield* Deferred.await(ready);
            yield* Deferred.succeed(release, true);
          } else {
            yield* Fiber.interrupt(fiber);
            yield* Deferred.succeed(replyRelease, true);
            yield* Deferred.await(ready);
          }
        }

        const completed = yield* Fiber.await(fiber);

        const ship = snapshot(key, {
          chain: lane === 4 && i % 2 === 0 ? [sealKey] : [],
          status: i % 5 === 0 ? "complete" : "active",
        });

        const context = protocol.ContextSchema.make({
          attachPending: true,
          due: { reconcile: true },
          inbox: [],
          kinds: {},
          owned: lane !== 6,
          renders: [],
          rulings: [],
          run: { boot: ship.boot, location: ship.location, pid: ship.pid },
          sessionID: input.sessionID,
          ship,
          version: 0,
          work: protocol.HeldWorkSchema.cases.Held.make({ job: input.job }),
          yielding: false,
        });

        const transition = reconciling.repairingState(
          machine.proofSetup,
          (plan) => plan
        ).invoke;

        const next = Exit.isSuccess(completed)
          ? transition.onDone({ context, event: { output: completed.value } })
          : undefined;

        const reply = (yield* Deferred.isDone(pending))
          ? outcome(yield* Deferred.await(pending))
          : undefined;

        yield* channel.forget(input.job.requestId);

        return [outcome(completed), reply, next];
      });

      return yield* withDesk(effect, scope).pipe(Effect.provide(stampLayer));
    });

  const renderCase = (op, key, lane) =>
    Effect.gen(function* renderPlan() {
      const scope = yield* Scope.Scope;
      const began = yield* Deferred.make();
      const allow = yield* Deferred.make();
      const sessionID = `ses_${key}`;
      const requestId = `render:${key}`;

      const plan = {
        id: `msg_${key}`,
        origin: "msg_origin",
        rendered: false,
        text: `plan ${key}`,
      };

      const base = snapshot(key, lane === 7 ? {} : { plan });
      const held = [5, 6, 12, 13].includes(lane);

      let saved =
        lane === 9
          ? { corrupt: key }
          : state.toStored(
              snapshot(key, {
                plan: {
                  ...plan,
                  id: lane === 1 ? "msg_stale" : plan.id,
                  rendered: lane === 3,
                },
                request: `current-${key}`,
                status: lane === 8 ? "paused" : "active",
              })
            );

      const host = hostWith({
        get: (id) => observe("get", id).pipe(Effect.map(() => saved)),
        remove: (id) =>
          observe("remove", id).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (id === `ship:${sessionID}`) {
                  saved = undefined;
                }
              })
            )
          ),
        set: (id, raw) =>
          observe("set-start", [id, raw]).pipe(
            Effect.andThen(Deferred.succeed(began, true)),
            Effect.andThen(held ? Deferred.await(allow) : Effect.void),
            Effect.andThen(
              lane === 10
                ? fault("write unavailable")
                : observe("set-landed", id).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        saved = raw;
                      })
                    )
                  )
            )
          ),
      });

      const writerLayer = Layer.provide(
        storage.ShipWriter.layer,
        Layer.mergeAll(
          Layer.succeed(platform.Host, host),
          Layer.succeed(platform.Mailroom, room(scope))
        )
      );

      const effect = Effect.gen(function* effect() {
        const writer = yield* storage.ShipWriter;
        const { renders } = yield* desk.ShipReplies;
        const pending = yield* renders.open(requestId);

        const input = protocol.InvokeInputs.renderCommitted.make({
          base,
          render: lane !== 4,
          requestId,
          sessionID,
          text: lane === 11 ? undefined : `render ${key}`,
        });

        if (lane === 2) {
          yield* writer.drop(sessionID);
        }

        const waiter = yield* forkNow(
          Deferred.await(pending).pipe(
            Effect.timeoutOption(renders.deadline),
            Effect.ensuring(renders.forget(requestId)),
            Effect.onExit((exit) => observe("waiter", outcome(exit)))
          )
        );

        if (lane === 5) {
          yield* TestClock.adjust("5 seconds");
        }

        const write =
          op === "render"
            ? writer.commitRender(sessionID, base, input.render)
            : rendering.proofBody({ input });

        const worker = yield* forkNow(write);
        let deletion;

        if (held) {
          yield* Deferred.await(began);

          switch (lane) {
            case 5: {
              yield* TestClock.adjust("5 seconds");
              break;
            }

            case 6: {
              yield* Fiber.interrupt(waiter);
              break;
            }

            case 12: {
              yield* TestClock.adjust("10 seconds");
              record("render waiter deadline settled", yield* finish(worker));
              break;
            }

            default: {
              record("queue deletion", sessionID);
              deletion = yield* forkNow(writer.drop(sessionID));
            }
          }

          record("release render write", key);
          yield* Deferred.succeed(allow, true);
        }

        const output = yield* finish(worker);
        yield* writer.landed(sessionID);
        const dropped = deletion && (yield* finish(deletion));

        if (op === "render" || !(yield* Deferred.isDone(pending))) {
          yield* Fiber.interrupt(waiter);
        }

        return [output, yield* finish(waiter), saved, dropped];
      });

      return yield* withDesk(effect, scope).pipe(Effect.provide(writerLayer));
    });

  const run = {
    boot: recover,
    gap: recover,
    render: renderCase,
    repair,
    reply: renderCase,
    stamp: repair,
  };

  return async (op, i, lane) => {
    const key = draw(i);
    const tape = [];
    record = (name, input) => tape.push([name, exact(input, Option)]);

    const body =
      op === "stamp" || op === "repair"
        ? run[op](i, key, lane)
        : run[op](op, key, lane);

    const output = await Effect.runPromise(
      body.pipe(
        Effect.scoped,
        Effect.provide(TestClock.layer()),
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              const stable = message.map((part) =>
                Predicate.isString(part)
                  ? part.replaceAll(/(?:^|\n)[ \t]+at [^\n]+/gu, "")
                  : part
              );

              record("log", [logLevel, stable]);
            }),
          ])
        )
      )
    );

    return { output: exact(output, Option), tape };
  };
};

const baseline = await open(prior, oldRoot);
const candidate = await open(joined, nextRoot);
const operations = Object.keys(negatives);

const lanes = {
  boot: [0, 1, 2, 3, 4, 5],
  gap: [0, 1, 2, 3, 4, 5],
  render: Array.from({ length: 14 }, (_, i) => i),
  repair: [0, 2, 3, 4, 5, 6, 7, 8, 9],
  reply: Array.from({ length: 14 }, (_, i) => i),
  stamp: [0, 2, 3, 4, 5, 6, 7, 8, 9],
};

const recoveryBranches = [
  "mixed-two-pages",
  "empty-pages",
  "second-page-failure",
  "mailroom-closed",
  "actor-warning",
  "bounded-cohort",
];

const renderBranches = [
  "write-matching",
  "stale-plan",
  "deleted-before-read",
  "already-rendered",
  "no-render-request",
  "expired-waiter-before-durable-write",
  "canceled-waiter-before-durable-write",
  "no-base-plan",
  "paused",
  "malformed-storage",
  "write-failure",
  "no-reply-text",
  "writer-timeout-then-durable-write",
  "delete-queued-behind-write",
];

const stampBranches = {
  0: "failed-ask-foreign-stamp",
  2: "missing-record",
  3: "present-unstamped",
  4: "local-stamp",
  5: "bounded-ask-late-reply",
  6: "not-owned",
  7: "ask-answered",
  8: "ask-interrupted",
  9: "lookup-failure",
};

const branches = {
  boot: recoveryBranches,
  gap: recoveryBranches,
  render: renderBranches,
  reply: renderBranches,
  stamp: stampBranches,
};

const comparable = {
  boot: "page",
  gap: "page",
  render: "render",
  repair: "repair done",
  reply: "reply",
  stamp: "present record",
};

const enteredInput = (op, artifact) => {
  const entered = artifact.tape.filter(([name]) => name === comparable[op]);

  if (entered.length === 0 || op !== "gap") {
    return entered;
  }

  return [...artifact.tape.filter(([name]) => name === "keys"), ...entered];
};

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const witness = { boot: 0, gap: 0, render: 1, repair: 2, reply: 1, stamp: 0 };

// Sequential runs share one fixture tape, including all detached work to scope close.
const serial = (values, run) => Array.fromAsync(values, run);

const events = (sample, kind) =>
  sample.tape.flatMap(([name, value]) => (name === kind ? [value] : []));

const property = (recorded, key) =>
  recorded[1].find(([name]) => name === key)[1];

const witnessKey = draw(0);

const contrasts = {
  boot: [
    "foreign session adoption",
    (sample) => events(sample, "observe").includes(`ses_${witnessKey}_foreign`),
    false,
    true,
  ],
  gap: [
    "waiting session reconciled",
    (sample) => events(sample, "wanted").includes(`ses_${witnessKey}_waiting`),
    true,
    false,
  ],
  render: [
    "durable sets on stale plan",
    (sample) => events(sample, "set-landed").length,
    0,
    1,
  ],
  repair: [
    "known absent repair disposition",
    (sample) => property(property(sample.output[2], "decision"), "intent"),
    "LinkSeal",
    "Restore",
  ],
  reply: [
    "stale plan text returned",
    (sample) => events(sample, "channel")[0][2][1][0],
    "None",
    "Some",
  ],
  stamp: [
    "recorded foreign stamp",
    (sample) => property(sample.output[0][1], "value"),
    ["Some", ["Some", shipId(draw(20_000))]],
    ["Some", ["None"]],
  ],
};

const kill = async (op) => {
  const inverse = await open(joined, nextRoot, `?inverse=${op}`);
  const before = await baseline(op, 0, witness[op]);
  const clean = await candidate(op, 0, witness[op]);
  assert.deepEqual(clean, before, `unmutated negative witness: ${op}`);
  const changed = await inverse(op, 0, witness[op]);
  const input = enteredInput(op, before);
  assert.ok(input.length > 0, `stock witness did not enter: ${op}`);
  assert.deepEqual(
    enteredInput(op, changed),
    input,
    `inverse changed entered input: ${op}`
  );
  assert.equal(changed.output[0][0], "success");

  const [observation, select, expectedOld, expectedInverse] = contrasts[op];
  const old = select(before);
  const inverseValue = select(changed);
  assert.deepEqual(old, expectedOld, `unexpected stock witness: ${op}`);
  assert.deepEqual(
    inverseValue,
    expectedInverse,
    `semantic inverse survived: ${op}`
  );
  console.log(
    JSON.stringify({
      inputSha256: digest(input),
      inverse: inverseValue,
      killed: op,
      mode,
      observation,
      old,
      site: negatives[op][1],
    })
  );
};

const results = {};

const fullDraws = {
  boot: 10_002,
  gap: 10_002,
  render: 10_010,
  reply: 11_676,
  stamp: 18_000,
};

const reportSide = (op) => {
  const distinct = new Set();
  const inputs = createHash("sha256");
  const outputs = createHash("sha256");
  const schedule = createHash("sha256");
  const work = {};
  let entered = 0;
  let attempted = 0;

  return {
    add: (sample) => {
      const input = enteredInput(op, sample);
      attempted += 1;

      if (input.length > 0) {
        entered += 1;
        const key = digest(input);
        distinct.add(key);
        inputs.update(key);
      }

      outputs.update(digest(sample.output));
      schedule.update(digest(sample.tape));

      for (const [name] of sample.tape) {
        work[name] = (work[name] ?? 0) + 1;
      }
    },
    finish: () => ({
      attempted,
      distinct: distinct.size,
      entered,
      inputsSha256: inputs.digest("hex"),
      outputsSha256: outputs.digest("hex"),
      scheduleSha256: schedule.digest("hex"),
      work,
    }),
  };
};

const compare = async (op) => {
  const reports = (op === "stamp" ? ["stamp", "repair"] : [op]).map((name) => [
    name,
    reportSide(name),
    reportSide(name),
  ]);

  const count = mode === "full" ? fullDraws[op] : lanes[op].length;
  const branchAttempts = {};

  await serial(
    Array.from({ length: count }, (_, i) => i),
    async (i) => {
      const lane = lanes[op][i % lanes[op].length];
      const branch = branches[op][lane];
      const before = await baseline(op, i, lane);
      const after = await candidate(op, i, lane);
      assert.deepEqual(after, before, `${op} fixture ${i} (${branch})`);
      branchAttempts[branch] = (branchAttempts[branch] ?? 0) + 1;

      for (const [, old, next] of reports) {
        old.add(before);
        next.add(after);
      }
    }
  );

  for (const [name, priorReport, joinedReport] of reports) {
    const old = priorReport.finish();
    const next = joinedReport.finish();
    assert.deepEqual(next, old, `${name} side digests/counts`);
    assert.ok(
      old.distinct >= (mode === "full" ? 10_000 : 1),
      `not enough distinct actual inputs: ${name}`
    );
    assert.equal(old.distinct, old.entered, `duplicate actual input: ${name}`);
    results[name] = { branchAttempts, equal: true, new: next, old };
  }
};

if (mode === "negative") {
  await serial(operations, kill);
} else {
  await serial(
    operations.filter((op) => op !== "repair"),
    compare
  );
  console.log(
    JSON.stringify({
      mode,
      operations: results,
      seed,
    })
  );
}
