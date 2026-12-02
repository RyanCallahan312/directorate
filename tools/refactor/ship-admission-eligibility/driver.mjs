import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

import { Effect, Option, Predicate } from "effect";
import { initialTransition, transition } from "xstate";

const [side, op, limitText, mutation] = process.argv.slice(2);
const limit = Number(limitText);
const shipUrl = new URL("../src/workflow/ship/", import.meta.url).href;
const source = (name) => import(new URL(name, shipUrl));
const hash = (text) => createHash("sha256").update(text).digest("hex");
const hex = (n, digits) => n.toString(16).padStart(digits, "0").slice(-digits);
const seed = 0x67_de_52_1b;
const word = 2 ** 32;
let rng = seed;

// Unsigned XOR with arithmetic keeps the original fixed-seed xorshift corpus.
const xor = (a, b) => {
  let left = a;
  let right = b;
  let combined = 0;

  for (let place = 1; left || right; place *= 2) {
    combined += ((left + right) % 2) * place;
    left = Math.floor(left / 2);
    right = Math.floor(right / 2);
  }

  return combined;
};

const roll = (n) => {
  rng = xor(rng, (rng * 2 ** 13) % word);
  rng = xor(rng, Math.floor(rng / 2 ** 17));
  rng = xor(rng, (rng * 2 ** 5) % word);

  return rng % n;
};

// Do not project through JSON or a Schema encode: both can erase an own undefined.
const value = (v) => {
  if (v === undefined) {
    return ["undefined"];
  }

  assert.ok(!Predicate.isFunction(v), "unclassified callback");

  if (Object(v) !== v) {
    const type =
      v === null
        ? "object"
        : Object.prototype.toString.call(v).slice(8, -1).toLowerCase();

    return [type, Object.is(v, -0) ? "-0" : v];
  }

  if (Array.isArray(v)) {
    return ["array", v.map(value)];
  }

  const proto = Object.getPrototypeOf(v);

  return [
    proto?.constructor?.name ?? null,
    Object.keys(v).map((key) => [key, value(v[key])]),
  ];
};

const digest = (v) => hash(JSON.stringify(value(v)));

const entries = { queue: [], sealedFor: [] };
let takeEntries = false;
let queueResult;
let sealedResult;
let parseCalls = 0;
let setup;
const effects = {};
const key = Symbol.for("ship admission eligibility proof");

globalThis[key] = {
  enter: (name, args) => {
    if (takeEntries) {
      entries[name].push(digest(args));
    }
  },
  logic: (name, make, config) => {
    effects[name] = config.effect;

    return make(config);
  },
  parsed: (result) => {
    if (takeEntries) {
      parseCalls += 1;
    }

    return result;
  },
  result: (name, result) => {
    if (takeEntries) {
      if (name === "queue") {
        queueResult = result;
      } else {
        sealedResult = result;
      }
    }

    return result;
  },
  setup: (make, config) => {
    setup = config;

    return make(config);
  },
};

const probe = `globalThis[Symbol.for(${JSON.stringify(key.description)})]`;
const enter = (name, args) => `${probe}.enter("${name}", [${args}]);`;

// Synchronous ESM loader hooks only, never write a product source file.
// A literal splice must match exactly once; the runner also pins raw blob IDs.
const replace = (text, from, to) => {
  assert.equal(text.split(from).length, 2, `proof splice: ${from}`);

  return text.replace(from, () => to);
};

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(shipUrl)) {
      return nextLoad(url, context);
    }

    const name = url.slice(shipUrl.length);
    let text = readFileSync(fileURLToPath(url), "utf-8");

    switch (name) {
      case "machine/job-routing.ts": {
        if (mutation === "fifo") {
          text = replace(
            text,
            "inbox: [...context.inbox, job]",
            "inbox: [job, ...context.inbox]"
          );
        }

        const endParams = "  trigger: typeof TriggerSchema.Type\n)";

        const trace = enter(
          "queue",
          "context, requestId, kind, label, trigger"
        );

        const observe = `${probe}.result("queue", {`;

        if (side === "prior") {
          text = replace(
            text,
            `${endParams} => ({`,
            `${endParams} => {\n${trace}\nreturn ${observe}`
          );
          text = replace(
            text,
            "});\n\nexport const aborted",
            "});\n};\n\nexport const aborted"
          );
        } else {
          text = replace(
            text,
            `${endParams} => {`,
            `${endParams} => {\n${trace}`
          );

          const head =
            "return {\n    context: {\n      ...context,\n      accepted: requestId,";

          text = replace(
            text,
            head,
            head.replace("return {", `return ${observe}`)
          );
          text = replace(
            text,
            "  };\n};\n\nexport const aborted",
            "  });\n};\n\nexport const aborted"
          );
        }

        break;
      }

      case "machine/route.ts": {
        if (mutation === "scope") {
          text = replace(
            text,
            "requestedScope !== undefined && trigger.scope !== requestedScope",
            "requestedScope !== undefined && trigger.scope === requestedScope"
          );
        }

        const head =
          "const sealedFor = (context: Context, trigger: SealedTrigger) => {";

        text = replace(
          text,
          head,
          `${head}\n${enter("sealedFor", "context, trigger")}`
        );
        text = replace(
          text,
          "parseRequest(state.request)",
          `${probe}.parsed(parseRequest(state.request))`
        );
        text = replace(
          text,
          "Sealed: (trigger) => sealedFor(context, trigger),",
          `Sealed: (trigger) => ${probe}.result("sealedFor", sealedFor(context, trigger)),`
        );
        break;
      }

      case "machine/machine.ts": {
        text = replace(
          text,
          "const setup = setupEffect({",
          `const setup = ${probe}.setup(setupEffect, {`
        );
        break;
      }

      case "desk.ts": {
        text += "\nexport { makeDesk as proofMakeDesk };\n";
        break;
      }

      case "effect/committed.ts":
      case "effect/linked.ts": {
        const actor = name.slice("effect/".length, -".ts".length);
        text = replace(
          text,
          "createEffectLogic({",
          `${probe}.logic("${actor}", createEffectLogic, {`
        );
        break;
      }

      default: {
        return nextLoad(url, context);
      }
    }

    return { format: "module-typescript", shortCircuit: true, source: text };
  },
});

const [
  { shipMachine },
  { parseShipCommand },
  { ShipDesk, ShipReplies, proofMakeDesk },
  { ShipWriter },
  { Mailroom },
  {
    startShip,
    ShipState,
    ReviewStep,
    FinishStep,
    RecheckStep,
    FixStep,
    completed,
    paused,
  },
  { HandoverSchema, WriteNumberSchema },
  { BootIdSchema },
  { MessageIdSchema, SessionIdSchema },
  { RequestIdSchema },
  { EpochMillis },
  { SealIdSchema },
  { ShipIdSchema },
] = await Promise.all([
  source("machine/machine.ts"),
  source("command.ts"),
  source("desk.ts"),
  source("storage.ts"),
  import("../src/platform/platform.ts"),
  source("state.ts"),
  source("protocol.ts"),
  source("run.ts"),
  import("../src/platform/host-id.ts"),
  import("../src/platform/reply-channel.ts"),
  import("../src/platform/stored.ts"),
  import("../src/seal/seal-id.ts"),
  import("../src/workflow/review/ship-link.ts"),
]);

hooks.deregister();

assert.ok(setup && effects.committed && effects.linked);

const kinds = [
  "COMMAND",
  "DELETED",
  "ENQUEUED",
  "IDLE",
  "MOVED",
  "SEALED",
  "SETTLED",
  "TERMINAL",
];

const scopes = ["branch", "local", "repository"];
const boot = BootIdSchema.make("ship-proof");
const run = { boot, location: "/proof", pid: 1 };
const requestId = (s) => RequestIdSchema.make(`req-${s}`);
const message = (s) => MessageIdSchema.make(`msg_${s}`);
const session = (s) => SessionIdSchema.make(`ses_${s}`);

const seal = (i, n) =>
  SealIdSchema.make(
    `directorate-${String(20_261_202_000_000 + i).padStart(14, "0")}-${hex(n, 6)}`
  );

const uuid = (i, n) =>
  ShipIdSchema.make(`${hex(n, 8)}-1234-4abc-8abc-${hex(i, 12)}`);

const epoch = (n) => EpochMillis.make(n);

const event = (type, id, i, n) => {
  const common = { requestId: id, type };
  const at = epoch(3 * i + (n % 3));

  switch (type) {
    case "COMMAND": {
      return {
        ...common,
        attachments: n % 2 === 0,
        command: parseShipCommand(
          [
            `try ${n}`,
            `forget ${message(n)}`,
            "forget extra words",
            "status",
            "pause",
            "resume",
            "stop",
            "--recheck",
            "--scope=",
          ][n % 9]
        ),
      };
    }

    case "ENQUEUED": {
      const inboxKinds = ["user", "other", { child: session(n) }];

      return {
        ...common,
        id: message(i),
        kind: inboxKinds[n % inboxKinds.length],
      };
    }

    case "IDLE": {
      return {
        ...common,
        seen: n % 3 ? { [session(i)]: at, [session(n)]: epoch(n) } : {},
      };
    }

    case "SEALED": {
      const sealed = { ...common, seal: seal(i, n) };

      if (n % 2) {
        sealed.ship = uuid(i, n);
      }

      if (Math.floor(n / 2) % 2) {
        sealed.scope = scopes[n % 3];
      }

      if (Math.floor(n / 4) % 2) {
        sealed.recheckOf = seal(i, n + 1);
      }

      return sealed;
    }

    case "SETTLED": {
      return { ...common, at, delivered: n % 2 === 0, id: message(i) };
    }

    case "TERMINAL": {
      const terminal = { ...common, at };

      if (n % 3) {
        terminal.reason = n % 2 ? "" : `exit ${n}`;
      }

      return terminal;
    }

    default: {
      return common;
    }
  }
};

const initial = (ship, i, n) => {
  const input = {
    attaching: false,
    handed: HandoverSchema.make({
      inbox: [],
      kinds: n % 2 ? { [message(i)]: "user" } : {},
    }),
    owed: false,
    owned: ship !== undefined,
    run,
    sessionID: session(i),
  };

  if (ship !== undefined) {
    input.ship = ship;
  }

  const [snapshot] = initialTransition(shipMachine, input);

  return snapshot;
};

const advance = (snapshot, incoming) =>
  transition(shipMachine, snapshot, incoming);

const done = (snapshot, src, output) => {
  const children = Object.entries(snapshot.children);
  const [id] = children.find(([, child]) => child.src === src) ?? [];

  assert.ok(
    id,
    `missing ${src}: ${children.map(([childId, child]) => [childId, child.src])}`
  );

  return advance(snapshot, { actorId: id, output, type: "xstate.done.actor" });
};

const load = (snapshot, ship, owned, now) =>
  done(
    snapshot,
    "load",
    Option.some({
      attaching: undefined,
      now,
      owned,
      session: undefined,
      ship,
    })
  );

// Use the real completion effects and reply dispatcher with recording ports.
// The synthetic load and attach completions are boundaries, not replacement routing.
const ports = () => {
  const tape = [];

  const channel = (name) => ({
    reply: (id, exit) =>
      Effect.sync(() => {
        tape.push(["reply", name, id, exit]);

        return true;
      }),
  });

  const channels = Object.fromEntries(
    ["commands", "events", "hooks", "renders"].map((name) => [
      name,
      channel(name),
    ])
  );

  const desk = Effect.runSync(
    proofMakeDesk().pipe(
      Effect.provideService(Mailroom, { beforeClose: () => Effect.void }),
      Effect.provideService(ShipReplies, channels)
    )
  );

  const write = (name) => (sessionID, ship) =>
    Effect.sync(() => {
      tape.push([name, sessionID, ship]);
      const result = { owned: true, ship, version: WriteNumberSchema.make(1) };

      return name === "link" ? Option.some(result) : result;
    });

  const execute = (effect) =>
    Effect.runSync(
      effect.pipe(
        Effect.provideService(ShipDesk, desk),
        Effect.provideService(ShipWriter, {
          commit: write("commit"),
          link: write("link"),
        })
      )
    );

  return { execute, tape };
};

const effectViews = (descriptors, io) =>
  descriptors.map((descriptor) => {
    const { type, params } = descriptor;

    // Action closures, machine self and callback identity are not observables.
    switch (type) {
      case "@xstate.spawn": {
        return [type, descriptor.id, descriptor.src, descriptor.input];
      }

      case "@xstate.start":
      case "@xstate.stop": {
        return [type, descriptor.id ?? descriptor.actor?.id];
      }

      case "done":
      case "supersede": {
        const [input] = params.args;
        assert.ok(
          input.job,
          `missing job: ${JSON.stringify(Object.keys(params))}`
        );
        io.execute(setup.actions[type](input));
        const { self: _self, ...observableArgs } = input;

        return [type, observableArgs];
      }

      default: {
        throw new Error(
          `unclassified descriptor ${type}: ${JSON.stringify(Object.keys(params ?? {}))}`
        );
      }
    }
  });

const observed = ([snapshot, descriptors], io) => ({
  children: Object.entries(snapshot.children).map(([id, child]) => [
    id,
    child.src,
  ]),
  context: snapshot.context,
  effects: effectViews(descriptors, io),
  error: snapshot.error,
  output: snapshot.output,
  stateInputs: snapshot.getInputs(),
  status: snapshot.status,
  tags: [...snapshot.tags].toSorted(),
  timers: snapshot.timers,
  value: snapshot.value,
});

const newShip = (i, n, request, step = ReviewStep.make({})) =>
  startShip({
    ...run,
    id: uuid(i, n),
    request,
    startedAt: epoch(i),
    step,
  });

const admissionId = (inbox, i, n) => {
  if (n % 31 === 0) {
    return RequestIdSchema.make("");
  }

  const [ahead] = inbox;

  return n % 17 === 0 && ahead ? ahead.requestId : requestId(i);
};

const admission = (i, n, io) => {
  const type = kinds[i % kinds.length];
  const phase = i % 3;
  const ship = newShip(i, n, "--scope local");
  let before = initial(ship, i, n);

  if (phase === 0) {
    const hold = {
      requestId: requestId(`hold-${i}`),
      scope: "branch",
      seal: seal(i, n + 1),
      ship: ship.id,
      type: "SEALED",
    };

    [before] = advance(before, hold);
    [before] = load(before, ship, true, epoch(n));
    assert.ok(before.matches({ live: { progress: "committing" } }));
  } else if (phase === 1) {
    [before] = advance(before, event("COMMAND", requestId(`hold-${i}`), i, n));
    assert.ok(
      before.matches({ live: { progress: { preemptible: "loading" } } })
    );
  }

  if (phase !== 2) {
    const queueLength = i === 0 ? 1 : 1 + (n % (n % 11 ? 6 : 41));

    for (let j = 0; j < queueLength; j += 1) {
      const next = kinds[(n + j) % kinds.length];
      [before] = advance(
        before,
        event(
          next === "DELETED" ? "MOVED" : next,
          requestId(`ahead-${i}-${j}`),
          i,
          n + j
        )
      );
    }
  }

  if (n % 2) {
    [before] = advance(before, {
      requestId: requestId(`hold-${i}`),
      type: "cancel",
    });
  }

  const id = admissionId(before.context.inbox, i, n);
  const target = event(type, id, i, n);
  takeEntries = true;
  const result = advance(before, target);
  takeEntries = false;
  assert.ok(queueResult);

  return {
    admission: queueResult,
    after: observed(result, io),
    before: before.context,
    beforeValue: before.value,
    category: `${type}/${["committing", "loading", "idle"][phase]}`,
    event: target,
    sameHeld: before.context.work === result[0].context.work,
  };
};

const variants = [
  "mismatch",
  "matching",
  "unscoped",
  "empty",
  "no-equals-value",
  "bad-flag-value",
  "scope-omitted",
  "only-valid-flag",
  "lookalike",
  "cross-ship",
  "absent",
  "not-owned",
  "complete",
  "kickoff-after-tip",
  "kickoff-not-review",
  "paused-kickoff",
  "finish-recheck",
  "recheck-step",
  "recheck-wrong-tip",
  "recheck-wrong-step",
  "recheck-absent-tip",
  "recheck-no-pointer",
  "recheck-step-other-seal",
  "kickoff-with-recheck",
];

const parserBypass = new Set([
  "complete",
  "cross-ship",
  "kickoff-after-tip",
  "kickoff-not-review",
  "not-owned",
]);

const kickoffRequest = (category, n, body) => {
  const wanted = scopes[n % 3];
  const other = scopes[(n + 1) % 3];

  const flags = [
    ` --scope=${wanted} `,
    `\u00A0--scope\t${wanted}\n`,
    `--scope ${wanted} `,
  ];

  const request = `${flags[Math.floor(n / 16) % 3]}${body}`;

  switch (category) {
    case "mismatch": {
      return { request, scope: other };
    }

    case "unscoped": {
      return { request: body, scope: n % 2 ? wanted : undefined };
    }

    case "empty": {
      return {
        request: ["", " ", "\t\n"][n % 3],
        scope: n % 2 ? other : undefined,
      };
    }

    case "no-equals-value": {
      return {
        request: ["--scope=", "--scope", " \t--scope \n"][n % 3],
        scope: wanted,
      };
    }

    case "bad-flag-value": {
      return {
        request: `--scope=${["LOCAL", `bad-${n}`, '"local"', "local="][n % 4]} ${body}`,
        scope: wanted,
      };
    }

    case "scope-omitted": {
      return { request, scope: undefined };
    }

    case "only-valid-flag": {
      return { request: flags[n % 3], scope: wanted };
    }

    case "lookalike": {
      return { request: `--scope-${wanted} ${body}`, scope: other };
    }

    default: {
      return { request, scope: wanted };
    }
  }
};

const sealHistory = (category, addressed, i, n, body) => {
  const tip = seal(i, n);
  const further = seal(i, n + 1);
  let chain = [];
  let step = ReviewStep.make({});
  let recheckOf;

  if (!addressed) {
    chain = [
      ...Array.from({ length: 1 + (n % 7) }, (_, j) => seal(i, n + j + 2)),
      tip,
    ];
    recheckOf = tip;
    step = FinishStep.make({});
  }

  switch (category) {
    case "kickoff-after-tip": {
      chain = [tip];
      break;
    }

    case "kickoff-not-review": {
      step = n % 2 ? FinishStep.make({}) : undefined;
      break;
    }

    case "recheck-step": {
      step = RecheckStep.make({ fingerprint: body, seal: tip });
      break;
    }

    case "recheck-wrong-tip": {
      recheckOf = n % 2 ? chain[0] : further;
      break;
    }

    case "recheck-wrong-step": {
      step = n % 2 ? FixStep.make({ seal: tip }) : ReviewStep.make({});
      break;
    }

    case "recheck-absent-tip": {
      chain = [];
      break;
    }

    case "recheck-no-pointer": {
      recheckOf = undefined;
      break;
    }

    case "recheck-step-other-seal": {
      step = RecheckStep.make({ fingerprint: body, seal: further });
      break;
    }

    case "kickoff-with-recheck": {
      recheckOf = tip;
      break;
    }

    default: {
      break;
    }
  }

  return { chain, recheckOf, step, tip };
};

const eligibilityEvent = ({
  addressed,
  category,
  i,
  n,
  recheckOf,
  scope,
  ship,
  tip,
}) => {
  const target = {
    requestId:
      n % 13 === 0 && i !== 0 ? RequestIdSchema.make("") : requestId(i),
    seal: category === "recheck-step" && n % 7 === 0 ? tip : seal(i, n + 30),
    type: "SEALED",
  };

  if (scope !== undefined || n % 2) {
    target.scope = scope;
  }

  if (addressed) {
    target.ship =
      category === "cross-ship" ? uuid(i, n + 1) : (ship?.id ?? uuid(i, n));
  }

  if (recheckOf !== undefined || n % 2) {
    target.recheckOf = recheckOf;
  }

  return target;
};

const eligibility = (i, n, io) => {
  const variant = i % variants.length;
  const category = variants[variant];
  const addressed = variant < 16 || variant > 22;

  const malformed =
    (!addressed || parserBypass.has(category)) &&
    Math.floor(i / variants.length) % 2 === 1;

  const body = [`check ${n}\n💡`, `review ${n}\r\n`, ` mode:${n} `][n % 3];
  const { request, scope } = kickoffRequest(category, n, body);

  const { chain, recheckOf, step, tip } = sealHistory(
    category,
    addressed,
    i,
    n,
    body
  );

  let ship = ShipState.make({
    ...newShip(i, n, malformed ? `--scope=invalid-${n} ${body}` : request),
    chain,
    step,
  });

  if (category === "complete") {
    ship = completed(ship, body);
  }

  if (category === "paused-kickoff") {
    ship = paused(ship, body);
  }

  if (category === "absent") {
    ship = undefined;
  }

  const owned = ship !== undefined && category !== "not-owned";

  const target = eligibilityEvent({
    addressed,
    category,
    i,
    n,
    recheckOf,
    scope,
    ship,
    tip,
  });

  const waiting = advance(initial(ship, i, n), target);
  takeEntries = true;
  const routed = load(waiting[0], ship, owned, epoch(n));
  takeEntries = false;
  assert.ok(sealedResult);

  if (malformed) {
    assert.equal(
      parseCalls,
      0,
      `${category}: malformed request bypassed parser`
    );
  }

  const trail = [observed(waiting, io), observed(routed, io)];

  let terminal = trail
    .at(-1)
    .effects.find((effect) => effect[0] === "@xstate.spawn");

  let [position] = routed;

  if (terminal?.[2] === "attached") {
    const next = done(position, "attached", {
      failure: undefined,
      input: terminal[3],
    });

    trail.push(observed(next, io));
    [position] = next;
    terminal = trail
      .at(-1)
      .effects.find((effect) => effect[0] === "@xstate.spawn");
  }

  if (terminal && ["committed", "linked"].includes(terminal[2])) {
    const [actor, input] = terminal.slice(2);
    const output = io.execute(effects[actor]({ input }));
    trail.push(observed(done(position, actor, output), io));
  }

  return { category, event: target, malformed, route: sealedResult, trail };
};

const schedule = (result, tape) => {
  const snapshots = result.trail ?? [result.after];

  return {
    before: result.beforeValue,
    branch: result.route?.decision.intent,
    effects: snapshots.map((snapshot) =>
      snapshot.effects.map(([kind, , src]) => src ?? kind)
    ),
    inboxKind: result.event.kind,
    malformedBypass: result.malformed,
    parseCalls,
    states: snapshots.map(({ status, value: state }) => [status, state]),
    terminal: tape.map(([kind, channel]) =>
      kind === "reply" ? [kind, channel] : [kind]
    ),
  };
};

assert.ok(op === "queue" || op === "sealedFor");

assert.ok(
  mutation === "" ||
    (side === "candidate" &&
      limit === 1 &&
      ((op === "queue" && mutation === "fifo") ||
        (op === "sealedFor" && mutation === "scope")))
);

const unique = new Set();
const coverage = new Map();
const outcome = new Map();
const count = (map, name) => map.set(name, (map.get(name) ?? 0) + 1);
let witness;

for (let i = 0; i < limit; i += 1) {
  entries.queue.length = 0;
  entries.sealedFor.length = 0;
  queueResult = undefined;
  sealedResult = undefined;
  parseCalls = 0;
  const n = roll(0x7f_ff_ff_ff);
  const io = ports();
  const result = op === "queue" ? admission(i, n, io) : eligibility(i, n, io);
  assert.equal(entries[op].length, 1, `${op} case ${i}: actual entries`);
  assert.equal(
    entries[op === "queue" ? "sealedFor" : "queue"].length,
    0,
    `out-of-scope entry case ${i}`
  );
  const [input] = entries[op];
  assert.ok(
    !unique.has(input),
    `${op} case ${i}: duplicate entered argument tuple`
  );
  unique.add(input);
  count(coverage, result.category);
  count(
    outcome,
    `${result.route?.decision.intent ?? result.after.status}/replies=${io.tape.filter(([kind]) => kind === "reply").length}`
  );
  const output = { result, tape: io.tape };
  const observation = JSON.stringify(schedule(result, io.tape));
  console.log(
    `${op}\t${i}\t${result.category}\t${input}\t${digest(output)}\t${observation}`
  );

  if (limit === 1) {
    console.error(JSON.stringify(value(output)));
    witness =
      op === "queue"
        ? {
            ahead: result.before.inbox.map((job) => job.requestId),
            new: result.event.requestId,
            queue: result.after.context.inbox.map((job) => job.requestId),
          }
        : {
            chain: result.route.decision.input.write.chain,
            intent: result.route.decision.intent,
            reason: result.route.decision.input.write.reason,
            seal: result.event.seal,
            status: result.route.decision.input.write.status,
          };
  }
}

assert.equal(unique.size, limit);

if (limit >= variants.length) {
  assert.equal(coverage.size, 24);

  if (op === "sealedFor") {
    for (const intent of ["Answer", "AttachSeal", "CommitWrite"]) {
      for (const replies of [0, 1]) {
        assert.ok(
          outcome.has(`${intent}/replies=${replies}`),
          `${intent}/${replies}`
        );
      }
    }
  }
}

console.error(
  JSON.stringify({
    coverage: Object.fromEntries(coverage),
    distinct: unique.size,
    entered: limit,
    mutation,
    op,
    outcome: Object.fromEntries(outcome),
    seed: `0x${hex(seed, 8)}`,
    side,
    witness,
  })
);

if (mutation !== "") {
  process.exitCode = 1;
}
