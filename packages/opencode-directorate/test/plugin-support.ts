// What the plugin test files share: fixtures, seal and ship helpers, and the TUI and Desktop drivers.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runInThisContext } from "node:vm";

import type { Plugin as TuiPlugin } from "@opencode/plugin/tui";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Clock,
  Deferred,
  Effect,
  Exit,
  Schema,
  Scope,
  Stream,
  Tracer,
} from "effect";
import type { Duration } from "effect";
import { Zip } from "effect/encoding";
import { TestClock } from "effect/testing";

import type { Seal } from "../src/seal/record.ts";
import { SealJson } from "../src/seal/record.ts";
import tuiPlugin from "../src/tui.ts";
import { commandFixture } from "./fixtures.ts";
import {
  harness,
  present,
  sealOf,
  settled,
  state,
  testWorld,
} from "./harness.ts";
import type { TestRpcClient, ToolInput } from "./harness.ts";
import { runPromise } from "./logs.ts";

const decodeSeal = Schema.decodeUnknownSync(SealJson);

export const sealJson = (id: string) =>
  decodeSeal(readFileSync(path.join(state, id, "seal.json"), "utf-8"));

export const shipKey = (sessionID: string) => `ship:${sessionID}`;

export const shipState = (sessionID: string) =>
  Schema.decodeUnknownSync(Schema.JsonObject)(
    testWorld().storage.get(shipKey(sessionID))
  );

export const enqueueOrdinary = async (
  h: Awaited<ReturnType<typeof harness>>,
  delivery: "queue" | "steer"
) => {
  const data = { inboxID: SessionMessage.ID.create(), sessionID: h.S("lead") };
  await h.bus.emit({
    data: {
      ...data,
      item: {
        delivery,
        payload: { text: "Work on something else" },
        type: "user",
      },
    },
    type: "session.inbox.enqueued",
  });

  return () => h.bus.emit({ data, type: "session.inbox.delivered" });
};

interface AddFindingOverrides {
  brief?: string;
  consequence?: string;
  evidence?: string[];
  kind?: string;
  lens?: string;
  line?: number;
  path?: string;
  quote?: string;
  severity?: string;
  title?: string;
  trigger?: string;
}

export const add = (seal: string, o: AddFindingOverrides = {}) => ({
  consequence: "Infinity",
  evidence: ["src/a.ts:2"],
  kind: "defect",
  lens: "correctness",
  line: 2,
  path: "src/a.ts",
  quote: "export const div = (x: number, y: number) => x / y",
  seal,
  severity: "important",
  title: "Division by zero",
  trigger: "y=0",
  ...o,
});

export const fileShipFinding = async (
  h: Awaited<ReturnType<typeof harness>>
) => {
  const shipID = Schema.decodeUnknownSync(Schema.String)(
    shipState(h.S("lead")).id
  );

  const review = (tool: string, input: ToolInput, session = "reviewer") =>
    h.call(tool, input, "directorate_liaison", session);

  assert.ok(h.prompts[0]?.text.includes(shipID));

  const { content } = await review("directorate_seal", {
    scope: "local",
    ship: shipID,
  });

  const seal = sealOf(content);
  assert.deepEqual(
    shipState(h.S("lead")).chain,
    [seal],
    "the initial seal links at creation"
  );
  await review("directorate_diff", { seal });
  await h.call(
    "directorate_ledger_add",
    add(seal),
    "directorate_auditor",
    "scout"
  );

  const verdict = (
    id: string,
    decision: "confirmed" | "resolved",
    rationale: string,
    anchor?: { quote: string }
  ) =>
    h.call(
      "directorate_ledger_verdict",
      {
        evidence: ["src/a.ts:2"],
        id: "F1",
        ...anchor,
        rationale,
        seal: id,
        verdict: decision,
      },
      "directorate_compliance",
      "compliance"
    );

  await verdict(seal, "confirmed", "division is unguarded");
  const directive = await review("directorate_report", { seal });
  assert.match(directive.content, /\[Important\] Division by zero/u);

  return { review, seal, shipID, verdict };
};

/**
 * Virtual time from now for budget tests: `load` starts a plugin instance on it, `adjust` moves it on, `now` reads it,
 * and `entered` tells whether anything entered a span of that name.
 */
export const onVirtualTime = (
  body: (clock: {
    adjust: (duration: Duration.Input) => Promise<void>;
    load: (dir: string, ids?: string) => Promise<Harness>;
    now: () => Promise<number>;
    entered: (span: string) => boolean;
  }) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* virtualTime() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();
      const tracer = yield* Effect.tracer;
      const spans = new Set<string>();

      // The plugin captures its services when it loads, so the watch goes on every instance's runner.
      const watched = Tracer.make({
        context: tracer.context,
        span(options) {
          spans.add(options.name);

          return tracer.span(options);
        },
      });

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(
          Effect.provideService(effect, Tracer.Tracer, watched)
        );

      yield* Effect.promise(() =>
        body({
          adjust: (duration) =>
            Effect.runPromiseWith(context)(TestClock.adjust(duration)),
          entered: (span) => spans.has(span),
          load: (dir, ids) => harness(dir, ids, run),
          now: () => run(Clock.currentTimeMillis),
        })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

/** Rewrites a stored seal through its codec and class. */
export const reviseSeal = (id: string, revise: (s: Seal) => Seal) => {
  writeFileSync(
    path.join(state, id, "seal.json"),
    Schema.encodeSync(SealJson)(revise(sealJson(id)))
  );
};

const openCodeFixture = commandFixture(
  "opencode",
  `
const [command, action, value] = process.argv.slice(1);
if (/^ses_missing-/u.test(value) || value.includes("/ses_missing-")) {
  process.exit(1);
}
if (command === "session" && action === "export" && value.startsWith("ses")) {
  process.stdout.write(JSON.stringify({
    info: { id: value },
    messages: [{ text: "private transcript" }],
  }) + "\\n");
} else if (command === "api" && action === "get" &&
  /^\\/api\\/experimental\\/session\\/ses[\\w-]+\\/log\\?follow=false$/u.test(value)) {
  process.stdout.write('data: {"type":"session.created"}\\n\\n');
} else {
  process.exit(2);
}
`
);

export const exportHarness = (dir: string) =>
  harness(dir, undefined, undefined, undefined, undefined, openCodeFixture);

export const readArchive = (archive: string) =>
  runPromise(
    Stream.make(readFileSync(archive)).pipe(
      Stream.pipeThroughChannel(Zip.decode()),
      Stream.filter((entry) => entry.header.type === "File"),
      Stream.mapEffect((entry) =>
        Stream.mkString(Stream.decodeText(entry.body)).pipe(
          Effect.map((content) => [entry.header.path, content] as const)
        )
      ),
      Stream.runCollect,
      Effect.map((files) => new Map(files))
    )
  );

type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * Runs a directorate_wait call and tells when it follows the review: it has read who is running and only a committed
 * change, or a phase move, ends it from there.
 */
export const following = (signal: AbortSignal) => {
  const started = Deferred.makeUnsafe<true>();
  const tracer = Effect.runSync(Effect.tracer);

  return {
    run: <A, E>(effect: Effect.Effect<A, E>) =>
      runPromise(
        Effect.provideService(
          effect,
          Tracer.Tracer,
          Tracer.make({
            context: tracer.context,
            span(options) {
              if (options.name === "directorate_wait.follow") {
                Deferred.doneUnsafe(started, Exit.succeed(true));
              }

              return tracer.span(options);
            },
          })
        ),
        { signal }
      ),
    started: runPromise(Deferred.await(started), { signal }),
  };
};

/**
 * Virtual time for recovery tests. `load` starts a plugin instance on it, closing the one before as a reload does, and
 * resolves once it has booted and settled; `sweep` moves thirty seconds on (each live review's and ship's own watch
 * fires) and resolves once every activation has settled again.
 */
export const virtual = (
  body: (clock: {
    load: (dir: string, ids: string) => Promise<Harness>;
    sweep: () => Promise<void>;
  }) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* virtualTime() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();
      let current: Harness | undefined;

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(effect);

      const adjust = (duration: Duration.Input) =>
        run(TestClock.adjust(duration));

      yield* Effect.tryPromise(() =>
        body({
          load: async (dir, ids) => {
            if (current) {
              await run(Scope.close(current.scope, Exit.void));
              // A seal or ship from before the reload is older than the instance that recovers it.
              await adjust("1 second");
            }

            current = await harness(dir, ids, run);
            await settled(adjust);

            return current;
          },
          sweep: async () => {
            await adjust("30 seconds");
            await settled(adjust);
          },
        })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

export const LIAISON = "directorate_liaison";

export const FIXED_SOURCE = "export const a = 3\n";

/** A ship whose review reported one confirmed finding; its fix continuation is queued, not yet delivered. */
export const shipWithQueuedFix = async (h: Harness) => {
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", LIAISON, "lead");
  const finding = await fileShipFinding(h);
  await h.finish();
  assert.equal(h.synthetics.length, 1);

  return finding;
};

/** The same ship once the agent has been shown the fix instructions and is working on them. */
export const shipWithDeliveredFix = async (h: Harness) => {
  const finding = await shipWithQueuedFix(h);
  assert.match((await h.deliver()) ?? "", /Fix all confirmed findings/u);

  return finding;
};

/** A ship whose Liaison has sealed its review and not yet reported. */
export const shipWithOpenReview = async (h: Harness) => {
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", LIAISON, "lead");
  const shipID = String(shipState(h.S("lead")).id);

  const sealed = await h.call(
    "directorate_seal",
    { scope: "local", ship: shipID },
    LIAISON,
    "reviewer"
  );

  return { seal: sealOf(sealed.content), shipID };
};

export const patchShip = (
  sessionID: string,
  patch: Record<string, Schema.Json>
) => {
  testWorld().storage.set(shipKey(sessionID), {
    ...shipState(sessionID),
    ...patch,
  });
};

/** A ship whose turn settled with a background subagent still running: it waits for that subagent's notice. */
export const shipAwaitingWorker = async (h: Harness) => {
  const lead = Session.ID.make(h.S("lead"));
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("worker", "explore", "lead");
  await h.finish("lead", [
    {
      agent: "explore",
      childSessionID: Session.ID.make(h.S("worker")),
      description: "Background work",
      kind: "subagent",
      sessionID: lead,
    },
  ]);
  assert.equal(shipState(lead).status, "active");
  assert.equal(shipState(lead).inbox, undefined);

  return lead;
};

interface DialogOption {
  category?: string;
  description?: string;
  disabled?: boolean;
  group?: string;
  title: string;
  value: string | number | boolean | ToolInput;
}

interface DialogPrompt {
  description?: string;
  message?: string;
  options?: DialogOption[];
  title: string;
}

type DialogStepResult = DialogOption["value"] | undefined;

type DialogStep = (dialog: DialogPrompt) => DialogStepResult;

interface SeenDialog extends DialogPrompt {
  kind: string;
}

interface ToastMessage {
  description?: string;
  message?: string;
  title?: string;
  variant?: string;
}

interface AlertMessage {
  description?: string;
  message?: string;
  title: string;
}

interface TuiCommand {
  id: string;
  palette?: boolean;
  run: () => Promise<void>;
  slash?: { name: string };
}

interface TuiLayer {
  commands: TuiCommand[];
  mode?: string;
}

interface DesktopCommand {
  id: string;
  run: () => Promise<void>;
  slash?: { name: string };
}

interface DesktopRegistry {
  readonly id?: string;
}

interface DesktopContext {
  add: (_registry: DesktopRegistry, item: () => DesktopCommand) => void;
  client: string;
  dialogs: {
    alert: (a: AlertMessage) => Promise<void>;
    confirm: (dialog: DialogPrompt) => Promise<DialogStepResult>;
    prompt: (dialog: DialogPrompt) => Promise<DialogStepResult>;
    select: (dialog: DialogPrompt) => Promise<DialogStepResult>;
  };
  sessions: {
    current: () =>
      | ({ location?: { directory: string } } & {
          server: { client: TestRpcClient };
        })
      | undefined;
  };
  signal: AbortSignal;
  toast: { show: (t: ToastMessage) => void };
}

interface DesktopModule {
  exports: {
    default?: {
      setup: (context: DesktopContext) => void;
    };
  };
}

/**
 * The TUI part against a scripted user: each select, prompt, and confirm takes the next step, which answers from the
 * dialog's options. /directorate-configure is run as the TUI runs it, through the command the plugin's keymap layer registers.
 */
export const tui = (
  client: TestRpcClient,
  dir: string,
  steps: DialogStep[]
) => {
  const seen: SeenDialog[] = [];
  const toasts: ToastMessage[] = [];
  const alerts: AlertMessage[] = [];
  const layers: TuiLayer[] = [];

  const answer = (kind: string) => (dialog: DialogPrompt) => {
    seen.push({ kind, ...dialog });
    const step = steps.shift();
    assert.ok(step, `no step left for ${kind} "${dialog.title}"`);

    return Promise.resolve(step(dialog));
  };

  const context = {
    client,
    data: { location: { default: () => ({ directory: dir }) } },
    keymap: {
      layer: (factory: () => TuiLayer) => {
        layers.push(factory());
      },
    },
    location: { directory: dir },
    ui: {
      dialog: {
        alert: (a: AlertMessage) => {
          alerts.push(a);

          return Promise.resolve();
        },
        confirm: answer("confirm"),
        prompt: answer("prompt"),
        select: answer("select"),
      },
      format: { path: (p: string) => p },
      toast: {
        show: (t: ToastMessage) => {
          toasts.push(t);
        },
      },
    },
  };

  // SAFETY: test double provides every TUI Plugin.Context surface that tui.ts uses.
  tuiPlugin.setup(
    Object.assign(Object.create(null) as TuiPlugin.Context, context)
  );
  const [layer] = layers;
  assert.ok(layer);
  const [command] = layer.commands;
  assert.ok(command);

  return {
    alerts,
    command,
    layer,
    left: () => steps.length,
    run: () => command.run(),
    seen,
    toasts,
  };
};

/**
 * The GUI part as OpenCode Desktop loads it: the built dist/gui-experimental.cjs (npm test builds it first), evaluated
 * as CommonJS text with the modules the app provides. Each dialog takes the next step, as in tui().
 */
export const desktop = async (
  client: TestRpcClient,
  session: { location?: { directory: string } } | undefined,
  steps: DialogStep[],
  signal = new AbortController().signal
) => {
  const guiModule = await import("@opencode/plugin/gui");
  const rpcModule = await import("@opencode/plugin/rpc");
  const effectModule = await import("effect");

  const module: DesktopModule = { exports: {} };

  const require = (id: string) => {
    if (id === "@opencode/plugin/gui") {
      return guiModule;
    }

    if (id === "@opencode/plugin/rpc") {
      return rpcModule;
    }

    if (id === "effect") {
      return effectModule;
    }

    return assert.fail(
      `the GUI bundle requires ${id}, which the app does not provide`
    );
  };

  const bundleSource = readFileSync(
    new URL("../dist/gui-experimental.cjs", import.meta.url),
    "utf-8"
  );

  const evaluateBundle: (
    exports: DesktopModule["exports"],
    requireFn: typeof require,
    mod: DesktopModule
  ) => void = runInThisContext(
    `(function(exports, require, module) {\n${bundleSource}\n})`
  );

  evaluateBundle(module.exports, require, module);
  const seen: SeenDialog[] = [];
  const toasts: ToastMessage[] = [];
  const alerts: AlertMessage[] = [];
  const commands: DesktopCommand[] = [];

  const ask = (kind: string) => (dialog: DialogPrompt) => {
    seen.push({ kind, ...dialog });
    const step = steps.shift();
    assert.ok(step, `no step left for ${kind} "${dialog.title}"`);

    return Promise.resolve(step(dialog));
  };

  const ctx: DesktopContext = {
    add: (_registry, item) => {
      commands.push(item());
    },
    client: "the app's own server: used only with no session",
    dialogs: {
      alert: (a) => {
        alerts.push(a);

        return Promise.resolve();
      },
      confirm: ask("confirm"),
      prompt: ask("prompt"),
      select: ask("select"),
    },
    sessions: { current: () => session && { ...session, server: { client } } },
    signal,
    toast: {
      show: (t) => {
        toasts.push(t);
      },
    },
  };

  present(module.exports.default).setup(ctx);
  const [command] = commands;
  assert.ok(command);

  return {
    alerts,
    command,
    left: () => steps.length,
    seen,
    toasts,
  };
};

/** Picks the option with this title; it must be offered and enabled. */
export const pick = (title: string) => (d: DialogPrompt) => {
  const options = d.options ?? [];
  const o = options.find((x) => x.title === title);
  assert.ok(
    o && !o.disabled,
    `"${title}" not offered in "${d.title}": ${options.map((x) => x.title).join(", ")}`
  );

  return o.value;
};

export const esc = (): undefined => undefined;

/** A standalone review: a Liaison under `caller` that sealed the local changes and has not reported. */
export const openReview = async (h: Harness, session = "lead") => {
  await h.createSession(session, LIAISON, "caller");

  const sealed = await h.call(
    "directorate_seal",
    { mode: "default", target: { kind: "local" } },
    LIAISON,
    session
  );

  return h.sealOf(sealed.content);
};

/** The Liaison ended a turn of its review without reporting. */
export const idled = (h: Harness, session = "lead") => {
  h.projectOutcome("started", session);
  h.projectOutcome("succeeded", session);
};
