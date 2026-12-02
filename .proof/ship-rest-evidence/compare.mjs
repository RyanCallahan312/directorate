import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const [
  old,
  next,
  mode,
  product = "a2b30eebe38d6229e001430c9ec31e888c98a41c",
  delta = "8676dbc684fba47bc137151b7d0dfb6a6be5fa5d40b4e4bf2c1f86eed9d084fa",
] = process.argv.slice(2);

assert.ok([5, 7].includes(process.argv.length));

assert.ok(["smoke", "full", "negative"].includes(mode));

assert.ok(
  old !== next && [old, next].every((path) => path === realpathSync(path))
);

assert.equal(process.version, "v24.11.0");

const base = "95a915d83063c0c30a6deba77e6437f6da0f4155";
const pkg = "packages/opencode-directorate";
const foreign = "fb651aab-1f61-43d4-8a2d-9890bdb86d2b";

// The outer runner verifies the whole trees and exact approved proof additions.
const scope = [
  "bun.lock",
  "package.json",
  `${pkg}/package.json`,
  `${pkg}/src`,
  `${pkg}/test/fixtures.ts`,
];

const git = (root, ...args) =>
  execFileSync("git", ["-C", root, "-c", "core.abbrev=40", ...args], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30_000,
  });

const hash = (value) => createHash("sha256").update(value).digest("hex");

const pins = () => {
  assert.match(product, /^[0-9a-f]{40}$/u);
  assert.match(delta, /^[0-9a-f]{64}$/u);
  assert.equal(git(next, "cat-file", "-t", product).toString().trim(), "tree");
  assert.equal(
    git(next, "rev-parse", `${product}:${pkg}/src/workflow/ship`)
      .toString()
      .trim(),
    "2c6b745739e75671c4d0e9581ceda57b9884a20b"
  );
  assert.equal(
    hash(
      git(
        next,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--full-index",
        "--binary",
        base,
        product,
        "--"
      )
    ),
    delta
  );

  for (const [root, tree] of [
    [old, base],
    [next, product],
  ]) {
    git(root, "diff", "--cached", "--quiet", tree, "--", ...scope);
    git(root, "diff", "--quiet", "--", ...scope);
    assert.equal(
      git(root, "ls-files", "--others", "--exclude-standard", "--", ...scope)
        .length,
      0
    );
  }
};

pins();

const prefix = (root) =>
  pathToFileURL(`${root}/${pkg}/src/workflow/ship/`).href;

const wire = "directorate.ship-rest-evidence.enter";
let trace;

globalThis[Symbol.for(wire)] = (op, ...args) => {
  assert.ok(trace, `entry outside case: ${op}`);
  trace.push([op, ...args]);
};

const tap = (name, args) =>
  `globalThis[Symbol.for(${JSON.stringify(wire)})](${JSON.stringify(name)}, ${args});`;

const replace = (text, anchor, replacement) => {
  assert.equal(
    text.split(anchor).length,
    2,
    `stale/nonunique anchor: ${anchor}`
  );

  return text.replace(anchor, replacement);
};

const sites = {
  "decision.ts": [
    [
      "export const restingShip = (ship: ShipState | undefined) => {",
      "rest",
      "ship",
    ],
    [
      "export const consumeSucceededTurn = (ship: ShipState, unproven: string) => {",
      "consume",
      "ship, unproven",
    ],
  ],
  "handoff.ts": [
    [
      "why: string | undefined\n) => {",
      "relink",
      "ship, seal, stampEvidence, why",
    ],
  ],
  "host-evidence.ts": [
    ["manual = false\n  ) {", "decide", "sessionID, state, manual"],
    [
      "state: ShipState\n  ) {\n    const tip",
      "chain-reader",
      "sessionID, state",
    ],
    ["function* observeReview(seal: Seal) {", "review-reader", "seal"],
  ],
  "state.ts": [
    [
      "fromManualCommand: boolean\n) =>\n",
      "observed",
      "state, chain, fromManualCommand",
    ],
  ],
  "step.ts": [
    ["observation: ShipObservation\n) => {", "decision", "state, observation"],
  ],
};

const mutations = {
  "consume-parks-child": [
    "decision.ts",
    "return awaitsChildren(used)",
    "return !awaitsChildren(used)",
    "consume",
    "wake",
  ],
  "inspect-before-observed": [
    "host-evidence.ts",
    "const current = observedChain(state, state.chain, manual);",
    "",
    "decide",
    "ledger-hold",
  ],
  "inspect-empty-error-preserved": [
    "host-evidence.ts",
    "error: causeMessage(cause),",
    'error: causeMessage(cause) || "unknown",',
    "decide",
    "ledger-fail",
  ],
  "inspect-error-not-logged": [
    "host-evidence.ts",
    "Effect.succeed(inspectionError(Cause.fail(error)))",
    "Effect.logInfo(error).pipe(Effect.as(inspectionError(Cause.fail(error))))",
    "decide",
    "panel-ledger-fail",
  ],
  "relink-complete-stays-complete": [
    "handoff.ts",
    "return isShipComplete(ship)\n    ? { failure }",
    "return !isShipComplete(ship)\n    ? { failure }",
    "relink",
    "complete-foreign",
  ],
  "reported-seal-survives-failure": [
    "host-evidence.ts",
    "observation: { ...tip, ...review, reviews: state.chain.length }",
    'observation: { ...tip, ...review, ...("error" in review ? { seal: undefined } : {}), reviews: state.chain.length }',
    "decide",
    "panel-ledger-fail",
  ],
  "wake-before-park": [
    "decision.ts",
    "betweenOwnTurns && ship.wokeAt !== undefined",
    "betweenOwnTurns && ship.wokeAt !== undefined && !awaitsChildren(ship)",
    "rest",
    "wake",
  ],
};

registerHooks({
  load(url, context, load) {
    const result = load(url, context);
    const root = [old, next].find((side) => url.startsWith(prefix(side)));

    if (!root) {
      return result;
    }

    const moduleUrl = new URL(url);
    const file = moduleUrl.pathname.split("/").at(-1);

    if (!sites[file]) {
      return result;
    }

    let text = result.source.toString();
    const name = moduleUrl.searchParams.get("mutation");

    if (name) {
      assert.equal(root, next);
      const [location, anchor, replacement] = mutations[name];
      assert.equal(location, file);
      text = replace(text, anchor, replacement);

      if (name === "inspect-before-observed") {
        text = replace(
          text,
          "return {\n      current,\n      observation:",
          "return {\n      current: observedChain(state, state.chain, manual),\n      observation:"
        );
      }
    }

    for (const [anchor, op, args] of sites[file]) {
      let replacement = `${anchor}\n  ${tap(op, args)}`;

      if (op === "observed") {
        replacement = `${anchor}  (${tap(op, args).slice(0, -1)}, `;
      }

      if (op === "chain-reader") {
        replacement = anchor.replace(
          "    const tip",
          `    ${tap(op, args)}\n    const tip`
        );
      }

      text = replace(text, anchor, replacement);
    }

    if (file === "state.ts") {
      text = replace(
        text,
        "reviewsAtResume: fromManualCommand ? chain.length : state.reviewsAtResume,\n  });",
        "reviewsAtResume: fromManualCommand ? chain.length : state.reviewsAtResume,\n  }));"
      );
    }

    if (file === "host-evidence.ts") {
      text += "\nexport { make as proofMake };\n";

      if (root === next) {
        const anchor = "manual: boolean\n  ) {";
        text = replace(
          text,
          anchor,
          `${anchor}\n  ${tap("inspect", "sessionID, state, manual")}`
        );
      }
    }

    return { ...result, source: text };
  },
});

// Preserve presence, explicit undefined, prototypes and symbol keys across loaders.
const exact = (value) => {
  if (Object(value) !== value) {
    return value;
  }

  return [
    Object.getPrototypeOf(value)?.constructor?.name,
    Reflect.ownKeys(value)
      .filter((key) => !(value instanceof Error && key === "stack"))
      .toSorted((a, b) => String(a).localeCompare(String(b)))
      .map((key) => [
        String(key) === key ? key : [String(key)],
        exact(value[key]),
      ]),
  ];
};

const asJson = (value) =>
  JSON.stringify(value, (_, field) =>
    field === undefined ? { $undefined: true } : field
  );

const ports = new Set([
  "digest",
  "fingerprint",
  "ledger",
  "load",
  "pr",
  "root",
  "session",
]);

const open = async (root, mutation) => {
  const req = createRequire(`${root}/${pkg}/package.json`);
  const effect = (subpath) => import(pathToFileURL(req.resolve(subpath)).href);

  const src = (path) =>
    import(pathToFileURL(`${root}/${pkg}/src/${path}.ts`).href);

  const load = (file) =>
    import(
      `${prefix(root)}${file}.ts${
        mutations[mutation]?.[0] === `${file}.ts` ? `?mutation=${mutation}` : ""
      }`
    );

  const [
    { Effect, Option, DateTime, Cause, Exit, Fiber, Logger, References },
    { Digest },
    decision,
    state,
    handoff,
    evidence,
    platform,
    { Records },
    { RecordDamaged },
    { GitFailed },
    { Target },
    { Region },
    { Directive },
    { bareSeal, emptyLedger },
  ] = await Promise.all([
    effect("effect"),
    effect("effect/crypto"),
    load("decision"),
    load("state"),
    load("handoff"),
    load("host-evidence"),
    src("platform/platform"),
    src("records/records"),
    src("records/record-errors"),
    src("platform/git-command"),
    src("seal/target"),
    src("seal/region"),
    src("feature/report/directive"),
    import(pathToFileURL(`${root}/${pkg}/test/fixtures.ts`).href),
  ]);

  const calls = (name, args, output, spec, entered) =>
    Effect.suspend(() => {
      const event = [name, args];
      trace.push(event);

      if (spec.hold === name) {
        return Effect.callback(() => {
          trace.push(["callback", name]);
          entered();

          return Effect.sync(() => trace.push(["cancel", name]));
        });
      }

      if (spec.fail === name) {
        const failure =
          name === "load" || name === "ledger"
            ? new RecordDamaged({ id: args[0], what: spec.message })
            : new GitFailed({ message: spec.message });

        event.push("fail", failure);

        return Effect.fail(failure);
      }

      if (spec.defect === name) {
        const defect = new Error(spec.message);
        event.push("die", defect);

        return Effect.die(defect);
      }

      event.push("return", output);

      return Effect.succeed(output);
    });

  const decide = async (ship, spec, log) => {
    const { manual, seal: id, session } = spec;
    const location = { directory: spec.repo, worktree: spec.repo };

    const fields = {
      description: `sealed ${spec.repo}`,
      directive: Directive.make({ reasons: [], status: "complete" }),
      fingerprint: "current",
      id,
      ownerSession: session,
      pid: 10,
      postImage: spec.pr ? "commit" : "worktree",
      regions: [
        Region.make({
          file: spec.path,
          id: "R1",
          newEnd: 1,
          newStart: 1,
          patchEnd: 1,
          patchStart: 0,
          readBy: [],
        }),
      ],
      repo: spec.repo,
      target: spec.pr
        ? Target.make({ kind: "pr", pr: "7" })
        : Target.make({ kind: "local", paths: [spec.path] }),
    };

    if (spec.reported) {
      fields.reportedAt = DateTime.makeUnsafe(0);
    }

    if (spec.panel) {
      fields.panel = ["provider/missing"];
    }

    const record = bareSeal(fields);

    const { promise: ready, resolve: entered } = Promise.withResolvers();

    const port = (name, args, output) =>
      calls(name, args, output, spec, entered);

    const run = evidence.proofMake.pipe(
      Effect.flatMap((service) =>
        spec.stillPlanned === undefined
          ? service.decide(session, ship, manual)
          : service.stillPlanned(session, ship, { text: spec.stillPlanned })
      ),
      Effect.provideService(platform.Host, {
        location,
        session: {
          get: (input) =>
            port("session", [input], { agent: spec.agent, location }),
        },
      }),
      Effect.provideService(platform.GitCommands, {
        root: (...args) =>
          port("root", args, spec.elsewhere ? "/different" : spec.repo),
      }),
      Effect.provideService(Records, {
        load: (...args) =>
          port("load", args, spec.missing ? undefined : record),
        loadLedger: (...args) => port("ledger", args, emptyLedger),
      }),
      Effect.provideService(platform.Worktree, {
        fingerprint: (...args) => port("fingerprint", args, spec.fingerprint),
      }),
      Effect.provideService(platform.GitHub, {
        pr: (...args) =>
          port("pr", args, {
            baseRefOid: "9876543210",
            headFetched: false,
            headRefOid: "012345678901234567",
          }),
      }),
      Effect.provideService(Digest.Digest, {
        digestHex: (...args) => port("digest", args, hash(args[1])),
      }),
      Effect.provideService(References.MinimumLogLevel, "All"),
      Effect.provideService(
        Logger.CurrentLoggers,
        new Set([
          Logger.make(({ logLevel, message }) => log.push([logLevel, message])),
        ])
      )
    );

    let exit;

    if (spec.hold) {
      const fiber = Effect.runFork(run);
      const finished = Effect.runPromise(Fiber.await(fiber));
      await Promise.race([
        ready,
        finished.then(() => assert.fail(`did not reach ${spec.hold}`)),
      ]);
      await Effect.runPromise(Fiber.interrupt(fiber));
      exit = await finished;
      assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));

      return "Interrupted";
    }

    exit = await Effect.runPromiseExit(run);

    if (spec.defect) {
      assert.ok(
        Exit.isFailure(exit) &&
          Cause.hasDies(exit.cause) &&
          !Cause.hasFails(exit.cause)
      );

      return Cause.prettyErrors(exit.cause).map(({ message, name }) => ({
        message,
        name,
      }));
    }

    assert.ok(Exit.isSuccess(exit), Cause.pretty(exit.cause ?? Cause.empty));

    return exit.value;
  };

  return async (op, spec) => {
    trace = [];
    const ship = spec.state && state.ShipState.make(spec.state);
    const log = [];
    let result;

    if (op === "rest") {
      result = decision.restingShip(ship);
    }

    if (op === "consume") {
      result = decision.consumeSucceededTurn(ship, spec.message);
    }

    if (op === "relink") {
      const owners = { foreign, ours: ship?.id };

      const stamp =
        spec.stamp === "missing"
          ? Option.none()
          : Option.some(owners[spec.stamp]);

      result = handoff.relinked(ship, spec.relinkSeal, stamp, spec.why);
    }

    if (op === "decide") {
      result = await decide(ship, spec, log);
    }

    const entries = trace.filter(([name]) => name === op);
    assert.equal(entries.length, 1, `actual ${op} entry`);
    const [entry] = entries;
    const policy = trace.find(([name]) => name === "decision");

    if (op === "decide" && root === next) {
      assert.deepEqual(trace[1], ["inspect", ...entry.slice(1)]);
      trace.splice(1, 1);
    }

    const resultTrace = trace.map(([name, ...args]) => {
      if (name !== "decision") {
        return [name, ...args];
      }

      const [current, obs] = args;
      const { error, ...withoutError } = obs;
      // The refactor intentionally removed only the own undefined `error` on clean observations.
      assert.equal(
        Object.hasOwn(obs, "error"),
        error !== undefined || root === old
      );

      return [name, current, error === undefined ? withoutError : obs];
    });

    const order = trace.map(([name]) => name);
    trace = undefined;

    const branch =
      op === "rest"
        ? Object.getOwnPropertyDescriptor(result, "_tag")?.value
        : undefined;

    return {
      branch,
      entry,
      inputs: exact({
        entry,
        observedPorts: resultTrace.filter(([name]) => ports.has(name)),
        stillPlanned: spec.stillPlanned,
      }),
      log,
      order,
      outputs: exact({ log, result }),
      policy,
      result,
      schedule: exact({ branch, trace: resultTrace }),
    };
  };
};

const seed = 0x57_ab;
const operations = ["rest", "consume", "relink", "decide"];

const routes = [
  "wake",
  "park",
  "inbox",
  "queued",
  "paused",
  "complete-foreign",
  "empty",
  "unrendered",
  "panel-ledger-fail",
  "load-fail",
  "ledger-fail",
  "fingerprint-fail",
  "fingerprint-empty",
  "session-fail",
  "root-fail",
  "elsewhere",
  "agent",
  "unreported",
  "missing",
  "no-chain",
  "fresh",
  "changed",
  "pr",
  "load-hold",
  "session-hold",
  "root-hold",
  "ledger-hold",
  "fingerprint-hold",
  "ledger-defect",
];

const shipFixture = (n, name, chain, repo) => {
  const at = n + 1;
  const messageId = `msg_${n.toString(16).padStart(12, "0")}`;

  const status =
    {
      "complete-foreign": "complete",
      paused: "paused",
      "paused-clear": "paused",
      queued: "waiting",
    }[name] ?? "active";

  const ship = {
    boot: "test-boot",
    chain,
    id: `${n.toString(16).padStart(8, "0")}-1f61-43d4-8a2d-9890bdb86d2b`,
    location: repo,
    pid: 10,
    reason: "prior reason",
    request: `--scope=local review src/fixture-${at}.ts`,
    reviewsAtResume: Math.min(n % 8, chain.length),
    rounds: n % 32,
    startedAt: at,
    status,
  };

  if (["wake", "park", "inbox", "unrendered"].includes(name)) {
    ship.awaiting = Object.fromEntries(
      Array.from({ length: (n % 100) + 1 }, (_, j) => [`ses_child${j}`, at + j])
    );
  }

  if (name === "empty") {
    ship.awaiting = {};
  }

  if (name === "wake" || name === "inbox") {
    ship.wokeAt = n % 2 ? at : 0;
  }

  if (name === "inbox" || name === "queued" || name === "paused") {
    ship.inbox = { id: messageId };
  }

  if (name === "inbox") {
    ship.inbox.deliveredAt = n % 2 ? at : 0;
  }

  if (name === "unrendered" || (status === "active" && n % 2)) {
    ship.plan = {
      id: messageId,
      origin: messageId,
      rendered: name !== "unrendered",
      text: `plan ${at}`,
    };
  }

  return ship;
};

const fixture = (i, name) => {
  const n = (i * 2399 + seed) % 10_000;
  const at = 1 + Math.floor(n / 100);
  const seal = `directorate-20260101000000-${n.toString(16).padStart(6, "0")}`;

  const history = Array.from(
    { length: n % 9 },
    (_, j) =>
      `directorate-20260102000000-${(n + j).toString(16).padStart(6, "0")}`
  );

  const chain = name === "no-chain" ? [] : [...history, seal];
  const session = `ses_${n.toString(16).padStart(12, "0")}`;
  const repo = `/test/${n % 100}`;

  const fail = name.endsWith("-fail")
    ? name.replace("panel-", "").slice(0, -5)
    : undefined;

  const stamp =
    name === "complete-foreign"
      ? "foreign"
      : ["missing", "ours", "foreign", "unstamped"][n % 4];

  const relinkSeal =
    n % 5 === 0 && name !== "complete-foreign"
      ? seal
      : `directorate-20260103000000-${n.toString(16).padStart(6, "0")}`;

  return {
    agent: name === "agent" ? "directorate_liaison" : undefined,
    defect: name === "ledger-defect" ? "ledger" : undefined,
    elsewhere: name === "elsewhere",
    fail,
    fingerprint:
      { changed: `changed-${n}`, "fingerprint-empty": "" }[name] ?? "current",
    hold: name.endsWith("-hold") ? name.slice(0, -5) : undefined,
    manual: [undefined, false, true][n % 3],
    message: n % 4 ? `Could not inspect generation ${n}` : "",
    missing: name === "missing",
    panel: name === "panel-ledger-fail",
    path: `src/fixture-${at}.ts`,
    pr: name === "pr",
    relinkSeal,
    repo,
    reported: name !== "unreported",
    seal,
    session,
    stamp,
    state: shipFixture(n, name, chain, repo),
    why: [undefined, "", `Review ${n} was unreadable`][n % 3],
  };
};

const witness = (name, record) => {
  const { policy, order, log } = record;
  assert.deepEqual(log, []);

  if (name === "panel-ledger-fail") {
    assert.deepEqual(order, [
      "decide",
      "chain-reader",
      "load",
      "session",
      "root",
      "observed",
      "review-reader",
      "ledger",
      "decision",
    ]);
    assert.ok(policy[2].seal?.reportedAt);
    assert.match(record.result.decision.reason, /these Seats did not finish/u);
  }

  if (name === "fingerprint-fail") {
    assert.deepEqual(order, [
      "decide",
      "chain-reader",
      "load",
      "session",
      "root",
      "observed",
      "review-reader",
      "ledger",
      "fingerprint",
      "decision",
    ]);
    assert.ok(policy[2].seal?.reportedAt);
    assert.match(
      record.result.decision.reason,
      /could not inspect the review/u
    );
  }

  if (name === "ledger-hold") {
    assert.deepEqual(order, [
      "decide",
      "chain-reader",
      "load",
      "session",
      "root",
      "observed",
      "review-reader",
      "ledger",
      "callback",
      "cancel",
    ]);
  }
};

const distinctInput = (op, entry) => {
  if (op !== "rest") {
    return entry;
  }

  const [, { awaiting, inbox, status, wokeAt }] = entry;

  return { awaiting, inbox, status, wokeAt };
};

const original = await open(old);

// One active case owns the instrumentation trace.
const sequential = (items, apply) => {
  const iterator = items.values();

  const advance = async () => {
    const { done, value } = iterator.next();

    if (!done) {
      await apply(value);

      return advance();
    }
  };

  return advance();
};

const inverse = {
  "consume-parks-child": (before, after) => {
    assert.ok(Object.keys(before.result.ship.awaiting).length > 0);
    assert.equal(before.result.from, undefined);
    assert.equal(after.result.ship, undefined);
    assert.deepEqual(exact(after.result.from), exact(before.result.ship));
  },
  "inspect-before-observed": (before, after) => {
    witness("ledger-hold", before);
    assert.equal(before.result, "Interrupted");
    assert.equal(after.result, "Interrupted");
    assert.deepEqual(
      after.order,
      before.order.filter((name) => name !== "observed")
    );
  },
  "inspect-empty-error-preserved": (before, after) => {
    assert.equal(before.policy[2].error, "");
    assert.equal(after.policy[2].error, "unknown");
    assert.match(before.result.decision.reason, /inspect the review \(\)/u);
    assert.match(
      after.result.decision.reason,
      /inspect the review \(unknown\)/u
    );
  },
  "inspect-error-not-logged": (before, after) => {
    assert.deepEqual(before.log, []);
    assert.equal(after.log.length, 1);
    const [[level, [error]]] = after.log;
    assert.equal(level, "Info");
    assert.equal(error.constructor.name, "RecordDamaged");
    assert.equal(error.message, "");
    assert.deepEqual(exact(after.result), exact(before.result));
  },
  "relink-complete-stays-complete": (before, after) => {
    assert.match(before.result.failure, /names another ship/u);
    assert.ok(!Object.hasOwn(before.result, "write"));
    assert.equal(after.result.failure, before.result.failure);
    assert.equal(after.result.write.status, "paused");
    assert.equal(after.result.write.reason, before.result.failure);
  },
  "reported-seal-survives-failure": (before, after) => {
    witness("panel-ledger-fail", before);
    assert.equal(after.policy[2].seal, undefined);
    assert.equal(after.policy[2].error, before.policy[2].error);
    assert.match(
      after.result.decision.reason,
      /^The ship: could not inspect the review/u
    );
  },
  "wake-before-park": (before, after) => {
    assert.equal(before.branch, "WokenByNotice");
    assert.equal(after.branch, "ParkedForChildren");
  },
};

if (mode === "negative") {
  const caught = [];

  await sequential(Object.entries(mutations), async ([name, mutation]) => {
    const [op, scenario] = mutation.slice(3);
    const mutated = await open(next, name);
    const spec = { ...fixture(0, scenario), message: "" };
    const before = await original(op, spec);
    const after = await mutated(op, spec);
    inverse[name](before, after);
    caught.push(name);
  });

  pins();
  console.log(JSON.stringify({ caught, mode }));
} else {
  const candidate = await open(next);
  const streams = ["inputs", "schedule", "outputs"];

  const seen = Object.fromEntries(
    operations.map((op) => [op, [new Set(), new Set()]])
  );

  const supplemental = Object.fromEntries(operations.map((op) => [op, [0, 0]]));

  const receipts = Object.fromEntries(
    operations.map((op) => [
      op,
      Object.fromEntries(
        streams.map((stream) => [
          stream,
          [createHash("sha256"), createHash("sha256")],
        ])
      ),
    ])
  );

  const compare = async (op, spec, name, count = true) => {
    const before = await original(op, spec);
    const after = await candidate(op, spec);

    for (const stream of streams) {
      assert.deepEqual(
        after[stream],
        before[stream],
        `${op}:${name}:${stream}`
      );
    }

    if (op === "decide") {
      witness(name, before);
      witness(name, after);
    }

    for (const [index, record] of [before, after].entries()) {
      if (count) {
        const identity = hash(asJson(exact(distinctInput(op, record.entry))));
        assert.ok(
          !seen[op][index].has(identity),
          `duplicate entered case ${op}:${name}`
        );
        seen[op][index].add(identity);
      } else {
        supplemental[op][index] += 1;
      }

      for (const stream of streams) {
        receipts[op][stream][index].update(`${asJson(record[stream])}\n`);
      }
    }

    return before;
  };

  const count = mode === "full" ? 10_000 : routes.length * 2;

  await sequential(
    Array.from({ length: count }, (_, i) => i),
    async (i) => {
      const name = routes[i % routes.length];
      const spec = fixture(i, name);

      const rest = ["wake", "park", "inbox"][i % 3];
      await compare("rest", fixture(i, rest), rest);
      await compare(
        "consume",
        fixture(i, ["park", "inbox", "unrendered", "empty", "fresh"][i % 5]),
        name
      );
      await compare("relink", spec, name);
      await compare("decide", spec, name);
    }
  );

  await compare("rest", {}, "absent", false);
  await compare("rest", fixture(0, "paused-clear"), "paused-clear", false);
  await compare("rest", fixture(0, "paused"), "paused-pending", false);
  await compare("rest", fixture(0, "queued"), "waiting", false);
  await compare("rest", fixture(0, "complete-foreign"), "complete", false);
  await compare("rest", fixture(0, "empty"), "empty", false);
  await compare(
    "relink",
    { ...fixture(0, "missing"), state: undefined },
    "absent",
    false
  );

  const emptyError = await compare(
    "decide",
    { ...fixture(0, "ledger-fail"), message: "" },
    "empty typed error",
    false
  );

  assert.match(
    emptyError.result.decision.reason,
    /could not inspect the review \(\)/u
  );

  const baseline = fixture(0, "unreported");
  const before = await compare("decide", baseline, "unreported", false);
  const { text } = before.result.decision;

  const same = await compare(
    "decide",
    { ...baseline, stillPlanned: text },
    "same action",
    false
  );

  const changed = await compare(
    "decide",
    { ...baseline, stillPlanned: `${text}\nchanged` },
    "changed action",
    false
  );

  assert.equal(same.result, true);
  assert.equal(changed.result, false);

  const cancelled = await compare(
    "decide",
    { ...baseline, hold: "load", stillPlanned: text },
    "cancel same action",
    false
  );

  assert.equal(cancelled.result, "Interrupted");

  const qualified = operations.map((op) => {
    const counts = seen[op].map((values) => values.size);
    assert.deepEqual(counts, [count, count]);
    assert.equal(...supplemental[op]);

    const digests = Object.fromEntries(
      streams.map((stream) => {
        const pair = receipts[op][stream].map((value) => value.digest("hex"));
        assert.equal(...pair, `${op}:${stream}`);

        return [stream, pair];
      })
    );

    return [op, { counts, ...digests, supplemental: supplemental[op] }];
  });

  pins();
  console.log(
    JSON.stringify({
      delta,
      mode,
      operations: Object.fromEntries(qualified),
      product,
      seed,
    })
  );
}
