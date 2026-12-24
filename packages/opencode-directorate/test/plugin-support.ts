// What the plugin test files share: fixtures, seal and ship helpers, and the TUI and Desktop drivers.
import assert from "node:assert/strict";

import type { Plugin as TuiPlugin } from "@opencode/plugin/tui";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Path,
  Schema,
  Scope,
  Tracer,
} from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import type { Seal } from "../src/seal/record.ts";
import { SealJson } from "../src/seal/record.ts";
import tuiPlugin from "../src/tui.ts";
import { loadDesktopBundle } from "./gui-bundle.ts";
import {
  DirectorateRpc,
  harness,
  sealOf,
  settled,
  state,
  testWorld,
} from "./harness.ts";
import type { RpcMethodInput, TestRpcClient, ToolInput } from "./harness.ts";
import { runPromise } from "./logs.ts";

export const readSealJson = Effect.fnUntraced(function* readSealJson(
  id: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.join(state, id, "seal.json"));

  return yield* Schema.decodeEffect(SealJson)(text);
});

export const readSealWhen = (id: string, ready: (seal: Seal) => boolean) =>
  readSealJson(id).pipe(
    Effect.repeat({ until: ready }),
    Effect.timeout("3 seconds")
  );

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

  return async () => {
    await h.bus.emit({ data, type: "session.inbox.delivered" });
  };
};

interface AddFindingOverrides {
  blast_radius?: string;
  brief?: string;
  consequence?: string;
  evidence?: string[];
  impact?: string;
  kind?: string;
  lens?: string;
  line?: number;
  path?: string;
  quote?: string;
  root_cause?: string;
  severity?: string;
  title?: string;
  trigger?: string;
  trigger_realism?: string;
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
    shipState(h.S("lead"))["id"]
  );

  const review = async (tool: string, input: ToolInput, session = "reviewer") =>
    await h.call(tool, input, "directorate_liaison", session);

  assert.ok(h.prompts[0]?.text.includes(shipID) === true);

  const { content } = await review("directorate_seal", {
    scope: "local",
    ship: shipID,
  });

  const seal = sealOf(content);
  assert.deepEqual(
    shipState(h.S("lead"))["chain"],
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

  const verdict = async (
    id: string,
    decision: "confirmed" | "resolved",
    rationale: string,
    anchor?: { quote: string }
  ) =>
    await h.call(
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
export const onVirtualTime = async (
  body: (clock: {
    adjust: (duration: Duration.Input) => Promise<void>;
    load: (dir: string, ids?: string) => Promise<Harness>;
    now: () => Promise<number>;
    entered: (span: string) => boolean;
  }) => Promise<void>
) => {
  await runPromise(
    Effect.gen(function* virtualTime() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context();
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

      const run = async <A, E>(effect: Effect.Effect<A, E>) =>
        await Effect.runPromiseWith(context)(
          Effect.provideService(effect, Tracer.Tracer, watched)
        );

      yield* Effect.promise(async () => {
        await body({
          adjust: async (duration) => {
            await Effect.runPromiseWith(context)(TestClock.adjust(duration));
          },
          entered: (span) => spans.has(span),
          load: async (dir, ids) => await harness(dir, ids, run),
          now: async () => await run(Clock.currentTimeMillis),
        });
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
};

/** Rewrites a stored seal through its codec and class. */
export const reviseSeal = Effect.fnUntraced(function* reviseSeal(
  id: string,
  revise: (s: Seal) => Seal
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const seal = yield* readSealJson(id);
  const text = yield* Schema.encodeEffect(SealJson)(revise(seal));

  yield* fs.writeFileString(path.join(state, id, "seal.json"), text);
});

type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * Runs a directorate_wait call and tells when it follows the review: it has read who is running and only a committed
 * change, or a phase move, ends it from there.
 */
export const following = (signal: AbortSignal) => {
  const started = Deferred.makeUnsafe<true>();
  const tracer = Effect.runSync(Effect.tracer);

  return {
    run: async <A, E>(effect: Effect.Effect<A, E>) =>
      await runPromise(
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
export const virtual = async (
  body: (clock: {
    load: (dir: string, ids: string) => Promise<Harness>;
    sweep: () => Promise<void>;
  }) => Promise<void>
) => {
  await runPromise(
    Effect.gen(function* virtualTime() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context();
      let current: Harness | undefined;

      const run = async <A, E>(effect: Effect.Effect<A, E>) =>
        await Effect.runPromiseWith(context)(effect);

      const adjust = async (duration: Duration.Input) => {
        await run(TestClock.adjust(duration));
      };

      yield* Effect.tryPromise({
        catch: (cause) => new Cause.UnknownError(cause),
        try: async () => {
          await body({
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
          });
        },
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
};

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

  const shipID = Schema.decodeUnknownSync(Schema.String)(
    shipState(h.S("lead"))["id"]
  );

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
  assert.equal(shipState(lead)["status"], "active");
  assert.equal(shipState(lead)["inbox"], undefined);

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

  const answer = (kind: string) => async (dialog: DialogPrompt) => {
    seen.push({ kind, ...dialog });
    const step = steps.shift();
    assert.ok(step, `no step left for ${kind} "${dialog.title}"`);

    return await Promise.resolve(step(dialog));
  };

  const context = {
    data: { location: { default: () => ({ directory: dir }) } },
    keymap: {
      layer: (factory: () => TuiLayer) => {
        layers.push(factory());
      },
    },
    location: { directory: dir },
    ui: {
      dialog: {
        alert: async (a: AlertMessage) => {
          alerts.push(a);

          await Promise.resolve();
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
  assert.equal(
    tuiPlugin.setup(
      Object.assign(fromPartial<TuiPlugin.Context>(context), { client })
    ),
    undefined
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
    run: async () => {
      await command.run();
    },
    seen,
    toasts,
  };
};

/** The public GUI bundle, evaluated with the modules OpenCode Desktop provides. */
export const desktop = async (
  client: TestRpcClient,
  session: { location?: { directory: string } } | undefined,
  steps: DialogStep[],
  signal = new AbortController().signal
) => {
  const bundle = import.meta
    .resolve("@rc312/opencode-directorate/gui-experimental");

  const plugin = await loadDesktopBundle(
    await Bun.file(new URL("init.js", bundle)).text()
  );

  const seen: SeenDialog[] = [];
  const toasts: ToastMessage[] = [];
  const alerts: AlertMessage[] = [];
  const commands: DesktopCommand[] = [];

  const ask = (kind: string) => async (dialog: DialogPrompt) => {
    seen.push({ kind, ...dialog });
    const step = steps.shift();
    assert.ok(step, `no step left for ${kind} "${dialog.title}"`);

    return await Promise.resolve(step(dialog));
  };

  const rpc = client.rpc(DirectorateRpc);

  const services = {
    Tabs: {
      List: () =>
        session
          ? [
              {
                active: true,
                server: "remote",
                directory: session.location?.directory,
              },
            ]
          : [],
    },
    Servers: { Current: () => "local" },
    Server: {
      RpcAsync: async (
        id: string,
        method: string,
        input: RpcMethodInput,
        target: { server: string; directory?: string }
      ) => {
        assert.equal(id, "directorate");
        assert.equal(target.server, session ? "remote" : "local");
        assert.equal(target.directory, session?.location?.directory);
        const fn = rpc[method];
        assert.ok(fn);

        try {
          const output = await fn(input);

          assert.ok(
            Schema.is(Schema.Json)(output),
            "OpenCode requires JSON RPC outputs"
          );

          return { ok: true, json: { output } };
        } catch (error) {
          return { ok: false, json: error };
        }
      },
    },
    Dialog: {
      AlertAsync: async (a: { title: string; body: string }) => {
        alerts.push({ title: a.title, description: a.body });

        await Promise.resolve();
      },
      ConfirmAsync: ask("confirm"),
      PromptAsync: async (a: { title: string; body: string }) =>
        await ask("prompt")({ title: a.title, description: a.body }),
      SelectAsync: async (a: {
        title: string;
        options: { label: string; value: string; group?: string }[];
      }) =>
        await ask("select")({
          title: a.title,
          options: a.options.map((o) => ({ ...o, title: o.label })),
        }),
    },
    Toast: {
      Success: (title: string, description: string) =>
        toasts.push({ title, description, variant: "success" }),
      Info: (title: string, description: string) =>
        toasts.push({ title, description }),
    },
  };

  const ctx = {
    AddCommand: (item: DesktopCommand) => {
      commands.push(item);
    },
    Disposing: {
      Connect: (stop: () => void) => {
        signal.addEventListener("abort", stop, { once: true });
      },
    },
    GetService: (name: keyof typeof services) => services[name],
  };

  plugin.setup(ctx);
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
    o && !(o.disabled === true),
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
    { mode: "standard", target: { kind: "local" } },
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
