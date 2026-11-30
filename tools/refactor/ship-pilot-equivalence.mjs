import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const pkg = new URL("../../packages/opencode-directorate/", import.meta.url);
const requireFromPackage = createRequire(new URL("package.json", pkg));
const { initialTransition, transition } = requireFromPackage("xstate");
const { Option } = requireFromPackage("effect");
const semBase = "e6e803f37e77c69426cb72983c4c773f323b34c8";
const seed = 0x51_a7_ca_fe;
const cases = 10_000;

const preemptible = [
  "attaching",
  "attributing",
  "blocking",
  "checkpointing",
  "classifying",
  "confirming",
  "deciding",
  "inquiring",
  "loading",
  "proving",
  "reconciling",
  "repairing",
];

const leaves = [
  ...preemptible,
  "committing",
  "dropping",
  "linking",
  "submitting",
];

const moved = { requestId: "held", type: "MOVED" };
const queued = { requestId: "queued", seen: {}, type: "IDLE" };
const deleted = { requestId: "deletion", type: "DELETED" };
const run = { boot: "equivalence", location: "/ship", pid: 1 };

const build = async (shipUrl, actorPath) => {
  const { shipMachine: machine } = await import(new URL(actorPath, shipUrl));
  const { parseShipCommand } = await import(new URL("command.ts", shipUrl));

  const { enqueued, ReviewStep, started } = await import(
    new URL("state.ts", shipUrl)
  );

  const ship = started({
    ...run,
    id: "4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    request: "",
    startedAt: 0,
    step: ReviewStep.make({}),
  });

  const waitingShip = enqueued(
    ship,
    { continuation: false, id: "msg_held" },
    false
  );

  const initial = initialTransition(machine, {
    attaching: false,
    handed: { inbox: [], kinds: {} },
    owed: false,
    owned: false,
    run,
    sessionID: "ses_probe",
  });

  const admitted = transition(machine, initial[0], moved);
  const waiting = transition(machine, admitted[0], queued);

  return {
    admitted,
    initial,
    machine,
    parseShipCommand,
    ship,
    waiting,
    waitingShip,
  };
};

const event = (model, choice, requestId) => {
  switch (choice) {
    case 0: {
      return { requestId, type: "MOVED" };
    }

    case 1: {
      return { requestId, type: "DELETED" };
    }

    case 2: {
      return { requestId, seen: { ses_child: 42 }, type: "IDLE" };
    }

    case 3: {
      return { type: "YIELD" };
    }

    case 4: {
      return { type: "RECONCILE" };
    }

    case 5: {
      return { requestId: moved.requestId, type: "cancel" };
    }

    default: {
      return {
        attachments: false,
        command: model.parseShipCommand("pause"),
        requestId,
        type: "COMMAND",
      };
    }
  }
};

const projectError = (error) =>
  error instanceof Error
    ? {
        fields: Object.fromEntries(
          Object.getOwnPropertyNames(error)
            .filter((key) => key !== "stack")
            .map((key) => [key, structuredClone(error[key])])
        ),
        name: error.name,
      }
    : structuredClone(error);

const projectState = (snapshot) => {
  const value = structuredClone(snapshot.value);
  const parent = value?.live?.progress?.preemptible;

  if (parent !== undefined) {
    assert.ok(preemptible.includes(parent));
    assert.deepEqual(Object.keys(value.live.progress), ["preemptible"]);
    value.live.progress = parent;
  }

  return {
    children: Object.keys(snapshot.children),
    context: structuredClone(snapshot.context),
    error: projectError(snapshot.error),
    inputs: structuredClone(snapshot.getInputs()),
    output: structuredClone(snapshot.output),
    status: snapshot.status,
    tags: snapshot.tags,
    value,
  };
};

const projectArgument = ({ self, ...data }) => ({
  data: Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, projectError(value)])
  ),
  self: self?.id,
});

const projectEffect = (effect) => {
  const { kind, type } = effect;

  if (kind === "action") {
    return {
      args: effect.args.map(projectArgument),
      kind,
      type,
    };
  }

  if (type === "@xstate.spawn") {
    return {
      id: effect.id,
      input: structuredClone(effect.input),
      kind,
      src: effect.src,
      type,
    };
  }

  if (type === "@xstate.start" || type === "@xstate.stop") {
    return { actor: effect.actor.id, id: effect.id, kind, type };
  }

  if (type === "@xstate.cancel") {
    return { event: structuredClone(effect.event), id: effect.id, kind, type };
  }

  if (type === "@xstate.terminate") {
    return {
      actor: effect.actor.id,
      error: projectError(effect.error),
      id: effect.id,
      kind,
      output: structuredClone(effect.output),
      status: effect.status,
      type,
    };
  }

  assert.equal(type, "@xstate.raise", "uncompared executable effect");

  return {
    delay: effect.delay,
    event: structuredClone(effect.event),
    id: effect.id,
    kind,
    occurrence: effect.occurrence,
    type,
  };
};

const compare = (old, next, label) => {
  assert.deepEqual(
    projectState(next[0]),
    projectState(old[0]),
    `${label}: state`
  );
  assert.deepEqual(
    next[1].map(projectEffect),
    old[1].map(projectEffect),
    `${label}: effects`
  );
};

const start = (model, leaf, hasWaitingJob) => {
  const node = model.machine.getStateNodeById(`ship.live.progress.${leaf}`);
  const [region, progressRegion, parent, child] = node.path;

  assert.equal(region, "live");
  assert.equal(progressRegion, "progress");
  assert.equal(child ?? parent, leaf);
  assert.equal(node.path.length, child === undefined ? 3 : 4);

  const progress = child === undefined ? parent : { [parent]: child };

  return model.machine.resolveState({
    context: (hasWaitingJob ? model.waiting : model.admitted)[0].context,
    value: { live: { context: "idle", progress, watch: "armed" } },
  });
};

const commandRead = (model, text, evidence) => {
  const [reading] = transition(model.machine, model.initial[0], {
    attachments: false,
    command: model.parseShipCommand(text),
    requestId: "read-command",
    type: "COMMAND",
  });

  const output =
    evidence === "answered"
      ? Option.none()
      : Option.some({
          attaching: undefined,
          now: 42,
          owned: evidence !== "elsewhere",
          session: { elsewhere: evidence === "elsewhere", fromAgent: false },
          ship: evidence === "queued" ? model.waitingShip : model.ship,
        });

  return transition(model.machine, reading, {
    actorId: "ship.live.progress.loading:0",
    output,
    type: "xstate.done.actor",
  });
};

const check = (base, candidate) => {
  compare(base.initial, candidate.initial, "initial");
  compare(base.admitted, candidate.admitted, "MOVED");
  compare(base.waiting, candidate.waiting, "MOVED → IDLE");
  compare(
    transition(base.machine, base.admitted[0], deleted),
    transition(candidate.machine, candidate.admitted[0], deleted),
    "MOVED → DELETED"
  );

  for (const text of [
    "pause",
    "status",
    "forget msg_held",
    "stop",
    "resume",
    "new ship",
  ]) {
    for (const evidence of ["stored", "queued", "elsewhere", "answered"]) {
      compare(
        commandRead(base, text, evidence),
        commandRead(candidate, text, evidence),
        `${text}: ${evidence}`
      );
    }
  }

  let state = seed;

  const nextInt = (limit) => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;

    return Math.floor(state / 256) % limit;
  };

  const visited = new Set();

  for (let index = 0; index < cases; index += 1) {
    const leaf = leaves[nextInt(leaves.length)];
    const waiting = nextInt(2) === 1;
    let previous = start(base, leaf, waiting);
    let current = start(candidate, leaf, waiting);

    visited.add(leaf);

    for (let step = 0; step < 5; step += 1) {
      const choice = nextInt(7);
      const requestId = `case-${index}-${step}`;

      const left = transition(
        base.machine,
        previous,
        event(base, choice, requestId)
      );

      const right = transition(
        candidate.machine,
        current,
        event(candidate, choice, requestId)
      );

      compare(left, right, `${requestId} ${leaf} event=${choice}`);
      [previous] = left;
      [current] = right;
    }
  }

  assert.deepEqual(visited, new Set(leaves));
};

const work = mkdtempSync(path.join(tmpdir(), "directorate-ship-equivalence-"));

try {
  const archive = path.join(work, "src.tar");

  execFileSync(
    "git",
    [
      "archive",
      `--output=${archive}`,
      `${semBase}:packages/opencode-directorate/src`,
    ],
    { cwd: repo }
  );
  execFileSync("tar", ["-xf", archive, "-C", work]);
  symlinkSync(
    fileURLToPath(new URL("node_modules", pkg)),
    path.join(work, "node_modules"),
    "dir"
  );
  writeFileSync(path.join(work, "package.json"), '{"type":"module"}\n');

  const [base, candidate] = await Promise.all([
    build(pathToFileURL(`${path.join(work, "workflow/ship")}/`), "actor.ts"),
    build(new URL("src/workflow/ship/", pkg), "machine/machine.ts"),
  ]);

  check(base, candidate);
  process.stdout.write(
    `${cases} Ship scripts matched sem-base (seed 0x${seed.toString(16)})\n`
  );
} finally {
  rmSync(work, { force: true, recursive: true });
}
