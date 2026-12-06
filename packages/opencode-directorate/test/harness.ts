import { afterEach } from "bun:test";
// The `bun:test` adapter for the fake OpenCode host in `blackbox/fake-host.ts`: the temporary state root and
// repositories, the activations each test builds and closes at its end, the holds it releases then, and the log and
// process-table checks after every test. Each test gets its own host world (storage, instruction entries, the inbox,
// session records) shared by every activation it builds unless it passes one: two Location activations, or an
// activation and the one a reload builds, see the same records; the next test starts from an empty one. Every
// activation in a test file shares one StateRoot. Importing this module registers the hooks that close each test's
// activations, release its holds, and verify its logs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Agent, Skill } from "@opencode/plugin/effect";
import {
  Cause,
  Clock,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Layer,
  Scope,
} from "effect";
import type { Duration, Types } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import pluginDefault from "../src/index.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import type { DirectorateRpc as DirectorateRpcDef } from "../src/rpc.ts";
import type { SettingsView, WriteResult } from "../src/settings/rpc.ts";
import {
  fakeHost,
  heldEventBus,
  hostWorld,
  present,
} from "./blackbox/fake-host.ts";
import type {
  HostWorld,
  PermissionHookEvent,
  ToolInput,
} from "./blackbox/fake-host.ts";
import { cachedGitSpawnerLayer } from "./cached-git-spawner.ts";
import { isolatedEnv } from "./env.ts";
import { initFixtureRepo, repoTemplate } from "./git-fixture.ts";
import { inspectionDeadLetters, inspectionQuiet } from "./globals.ts";
import { runPromise, runPromiseExit, verifyLogs } from "./logs.ts";
import { harnessWatchdogError } from "./sync.ts";
import type { CheckpointDiagnostics, GateOutcome } from "./sync.ts";

export { DirectorateRpc } from "../src/rpc.ts";

export { checkpoints, HarnessWatchdogError, sleepWitness } from "./sync.ts";

export type {
  ArmedSleep,
  CheckpointDiagnostics,
  Checkpoints,
  CheckpointSnapshot,
  GateOptions,
  GateOutcome,
  WatchdogOptions,
} from "./sync.ts";

export { SessionNotFound } from "./blackbox/doubles.ts";

export type { InboxItem } from "./blackbox/inbox.ts";

export { Denied, present } from "./blackbox/fake-host.ts";

export type {
  BusEvent,
  Hooks,
  HostWorld,
  JsonPrimitive,
  PermissionHookEvent,
  RegisteredTool,
  SessionHookEvent,
  ToolAfterEvent,
  ToolBeforeEvent,
  ToolContext,
  ToolInput,
} from "./blackbox/fake-host.ts";

export const runEach = <T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>
): Promise<void> =>
  runPromise(
    Effect.forEach(items, (item) => Effect.promise(() => fn(item)), {
      discard: true,
    })
  );

export const state = mkdtempSync(path.join(tmpdir(), "directorate-state-"));

// A global file inside a project's .opencode (as with OPENCODE_CONFIG_DIR=~/.opencode): <state>/home has no project file.
export const home = path.join(state, "home");
export const globalSettings = path.join(home, ".opencode", "directorate.json");

const env = isolatedEnv(state, globalSettings);

export const stateConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord(env)
);

// Every root the plugin resolves from that environment lies in the temporary directory.
for (const root of [state, env.HOME, env.XDG_STATE_HOME, env.XDG_CONFIG_HOME]) {
  assert.ok(
    path.resolve(root).startsWith(path.resolve(tmpdir())),
    `${root} is outside the temporary directory`
  );
}

export const plugin = pluginDefault;

export type HostContext = Parameters<typeof plugin.effect>[0];

export type CommandEditor = Parameters<
  Parameters<HostContext["command"]["transform"]>[0]
>[0];

export type CommandDefinition = Parameters<CommandEditor["add"]>[0];

export type SubmittedPrompt = Parameters<HostContext["session"]["prompt"]>[0];

export type SyntheticPrompt = Parameters<
  HostContext["session"]["synthetic"]
>[0];

export type CommandInvocation = Parameters<CommandDefinition["execute"]>[0];

export const dirs: string[] = [state];
export const scopes: Scope.Closeable[] = [];

/** Settles as each test ends, before its plugins close; a new one waits for the next test. */
const testEnd = () => {
  const signal = Deferred.makeUnsafe<true>();

  return { promise: Effect.runPromise(Deferred.await(signal)), signal };
};

let ending = testEnd();

/**
 * Waits for `held`, a read, write, admission, or event a test holds, or for the test's end, whichever is first: a test
 * whose assertion failed before it let go leaves nothing held, so closing its plugins never waits out a real cap.
 */
export const releasable = <A>(held: Promise<A>) =>
  Promise.race([held, ending.promise]);

/** `releasable` for an Effect, with the same Promise scheduling so scope close can interrupt held pulls. */
export const orTestEnd = <A, E, R>(held: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    held,
    Effect.promise(() => ending.promise)
  );

/**
 * Waits for `held`, returning `"released"` when `held` settles or `"cancelled"` if the test ends first.
 * Used for held event delivery so teardown never turns a held pull into a delivered or acknowledged event.
 */
export const orCancelAtTestEnd = <A, E, R>(
  held: Effect.Effect<A, E, R>
): Effect.Effect<GateOutcome, E, R> =>
  Effect.raceFirst(
    held.pipe(Effect.as("released" as const)),
    Effect.promise(() => ending.promise).pipe(Effect.as("cancelled" as const))
  );

// No actor of any activation a test built may drop an event: a dead letter is a protocol bug. Counted process-wide, so
// the closing of a test's plugins counts toward it too.
let deadLettersBefore = inspectionDeadLetters();

type AfterEachRegister = (fn: () => void | Promise<void>) => void;

/**
 * Registers the per-test cleanup hooks (closing activations, clearing global settings, checking dead letters and logs,
 * and resetting the test's host world). Standalone runs register via `bun:test`'s `afterEach`; multi-file Bun shards
 * preload `bun:test`'s global `afterEach` so every file in the shard receives the same isolation.
 */
export const registerHarnessAfterEach = (register: AfterEachRegister) => {
  // Each test closes its plugins, so no earlier review's watch or event consumer runs into a later test's seals. What
  // the test still holds goes first, however it ended.
  register(async () => {
    Deferred.doneUnsafe(ending.signal, Effect.succeed(true));

    await runPromise(
      Effect.forEach(
        scopes.splice(0),
        (scope) => Scope.close(scope, Exit.void),
        { discard: true }
      )
    );

    ending = testEnd();
  });

  // Global settings apply to every repository: no test leaves them for the next.
  register(() => {
    if (existsSync(home)) {
      rmSync(home, { force: true, recursive: true });
    }
  });

  register(() => {
    const deadLetters = inspectionDeadLetters();
    const dropped = deadLetters - deadLettersBefore;
    deadLettersBefore = deadLetters;
    assert.equal(dropped, 0, `${dropped} dead letters`);
  });

  // After the plugins close, so their last logs count toward the test that ran them.
  register(verifyLogs);

  // The next test starts from a host world of its own.
  register(() => {
    world = hostWorld();
    worlds.clear();
  });
};

if (process.env["DIRECTORATE_BUN_PRELOAD"] !== "1") {
  registerHarnessAfterEach(afterEach);
}

// Remove temporary roots when the process exits, so multiple files sharing one runner process keep their template and state root.
process.on("exit", () => {
  for (const d of dirs) {
    rmSync(d, { force: true, recursive: true });
  }
});

const repoDir = (): string => {
  const dir = realpathSync(
    mkdtempSync(path.join(tmpdir(), "directorate-repo-"))
  );

  dirs.push(dir);

  return dir;
};

export const repo = repoTemplate(repoDir, (dir) => {
  const g = (...a: string[]) =>
    execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" });

  initFixtureRepo(dir);
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1\n");
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 1\n");
  g("add", ".");
  g("commit", "-qm", "init");
  writeFileSync(
    path.join(dir, "src/a.ts"),
    "export const a = 2\nexport const div = (x: number, y: number) => x / y\n"
  );
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 2\n");
});

/** The fake host's event bus, holding an event until the test lets go or cancels on teardown. */
export const eventBus = (now: () => number) =>
  heldEventBus({ now, release: orCancelAtTestEnd, run: runPromise });

/** The running test's host world: every activation it builds shares it, unless given another. */
let world = hostWorld();

/** The worlds the running test's activations use, so a quiescence check sees every blocked wait. */
const worlds = new Set<HostWorld>();

/** The running test's host world. */
export const testWorld = () => world;

let uid = 0;

/** How many `session.wait` calls are blocked on an executing session now. */
export const blockedWaits = () =>
  [...new Set([world, ...worlds])].reduce(
    (blocked, each) => blocked + each.waits.blocked(),
    0
  );

/** Whether every open activation in the process is quiet: nothing asked or told in flight, no actor or Station busy. */
export const quiet = inspectionQuiet;

/**
 * Resolves once every activation is quiet, twice in a row a macrotask apart (an effect a timer or an event just woke
 * runs in between). A check of an executing session waits out its timeout: `adjust` moves a virtual clock past it.
 */
export const settled = async (
  adjust?: (duration: Duration.Input) => Promise<void>,
  signal?: AbortSignal
): Promise<void> => {
  signal?.throwIfAborted();

  if (quiet()) {
    await Effect.runPromise(Effect.yieldNow);
    signal?.throwIfAborted();

    if (quiet()) {
      return;
    }
  }

  if (adjust && blockedWaits()) {
    await adjust("250 millis");
  }

  await Effect.runPromise(Effect.yieldNow);

  return settled(adjust, signal);
};

/** False once `count` turns of the event loop have passed. */
const turns = (count: number): Promise<boolean> =>
  Effect.runPromise(
    (count === 0
      ? Effect.void
      : Effect.repeat(Effect.yieldNow, { times: count - 1 })
    ).pipe(Effect.as(false))
  );

/** Whether `promise` has settled within `hops` turns of the event loop: no real time is waited for. */
const settledWithin = (promise: Promise<unknown>, hops = 100) => {
  const settling = async () => {
    await Promise.allSettled([promise]);

    return true;
  };

  return Promise.race([settling(), turns(hops)]);
};

export interface SettleOnClockOptions {
  readonly checkpoints?: CheckpointDiagnostics;
  readonly label?: string;
  readonly state?: () => string;
}

/**
 * Moves `adjust`'s virtual clock on by `step` until `promise` settles, at most `steps` times, and returns it. Work that
 * waits on the clock (a deadline registered as the work reached it) is waited for by its own outcome, never by a real
 * delay: a step moves the clock only once the event loop has gone quiet without the work settling. If the work still
 * has not settled after all steps, fails immediately with a labeled `HarnessWatchdogError` instead of hanging.
 */
export const settleOnClock = <A>(
  promise: Promise<A>,
  adjust: (duration: Duration.Input) => Promise<void>,
  step: Duration.Input,
  steps = 3,
  options?: SettleOnClockOptions
): Promise<A> => {
  const stepUntilSettled = async (remaining: number): Promise<A> => {
    if (await settledWithin(promise)) {
      return promise;
    }

    if (remaining <= 0) {
      const details = [
        `did not settle after ${steps} step(s) of ${String(step)}`,
        `quiet=${quiet()}`,
        `blockedWaits=${blockedWaits()}`,
        options?.state?.(),
      ]
        .filter(Boolean)
        .join(", ");

      throw harnessWatchdogError({
        checkpoints: options?.checkpoints,
        label: options?.label ?? "settleOnClock",
        state: details,
      });
    }

    await adjust(step);

    return stepUntilSettled(remaining - 1);
  };

  return stepUntilSettled(steps);
};

/**
 * How many whole seconds `adjust`'s virtual clock moved, one at a time, before `promise` settled (at most `most`, then
 * the promise is still pending): what a bound the work keeps on the test clock is, to the second.
 */
export const secondsToSettle = async (
  promise: Promise<unknown>,
  adjust: (duration: Duration.Input) => Promise<void>,
  most: number,
  moved = 0
): Promise<number> => {
  if (moved === most || (await settledWithin(promise))) {
    return moved;
  }

  await adjust("1 second");

  return secondsToSettle(promise, adjust, most, moved + 1);
};

export type RpcMethodInput =
  | { previous?: ToolInput; scope: string; settings: ToolInput }
  | undefined;

export type RpcMethodOutput = SettingsView | WriteResult;

export interface RpcError {
  message: string;
  type: string;
}

export interface RpcHandlerContext {
  error: (type: string, message: string) => RpcError;
}

export type RpcHandler = (
  input: RpcMethodInput,
  context: RpcHandlerContext
) => Effect.Effect<RpcMethodOutput, RpcError>;

export type RpcHandlerMap = Record<string, RpcHandler>;

export interface TestRpcClient {
  rpc: (
    def: typeof DirectorateRpcDef
  ) => Record<string, (input: RpcMethodInput) => Promise<RpcMethodOutput>>;
}

export const sealOf = (out: string): string => {
  const seal =
    /(?:Containment sealed|Resumed containment) `(?<seal>directorate-[^`]+)`/u.exec(
      out
    )?.groups?.["seal"];

  assert.ok(seal, out);

  return seal;
};

export const permissionEvent = (
  agent: string | undefined,
  action: string,
  resource: string
): PermissionHookEvent => ({
  action,
  agent,
  effect: "allow",
  resources: [resource],
  sessionID: "ses_primary",
});

/**
 * One plugin activation over the fake host. Session ids are unique per harness (real ones are), unless `ids` shares them
 * across a reload. Its host world is the test's, unless `world` names another. Pass `"native"` for the plugin's own spawner.
 */
export const harness = async (
  dir: string,
  ids?: string,
  run = runPromise,
  deny: (request: { action: string; resources: string[] }) => boolean = () =>
    false,
  existing?: { agent: Types.DeepMutable<Agent.Info>; skill: Skill.Info },
  commandsLayer:
    | Layer.Layer<ChildProcessSpawner>
    | Layer.Layer<never>
    | "native" = cachedGitSpawnerLayer,
  activate = plugin.effect,
  host: HostWorld = world
) => {
  const tag = ids ?? `h${(uid += 1)}`;
  const S = (name: string) => SessionIdSchema.make(`ses_${name}-${tag}`);
  // The host stamps events and messages with its clock, which a test may have made virtual.
  const clock = await run(Clock.Clock);

  worlds.add(host);

  const fake = fakeHost<ReturnType<typeof S>, RpcHandler>({
    deny,
    directory: dir,
    existing,
    now: () => clock.currentTimeMillisUnsafe(),
    release: releasable,
    releaseEffect: orCancelAtTestEnd,
    run,
    session: S,
    world: host,
  });

  const { rpcs } = fake;
  const scope = Scope.makeUnsafe();
  scopes.push(scope);

  // SAFETY: the fake host provides every HostContext domain that the plugin touches.
  const hostContext = Object.assign(
    Object.create(null) as HostContext,
    fake.context
  );

  await run(
    activate(hostContext).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provide(
        Layer.merge(
          stateConfig,
          commandsLayer === "native" ? Layer.empty : commandsLayer
        )
      )
    )
  );

  /** As the TUI's promise client: input decoded by the method's schema, JSON back, a failure thrown as { type, message }. */
  const client: TestRpcClient = {
    rpc: (def) =>
      Object.fromEntries(
        Object.entries(def.methods).map(([name, method]) => [
          name,
          async (input: RpcMethodInput) => {
            const validated = await method.input["~standard"].validate(input);

            if (validated.issues) {
              throw new Error(
                validated.issues.map((issue) => issue.message).join("; ")
              );
            }

            const { handlers } = present(rpcs.get(def.id));
            const handler = present(handlers[name]);

            const exit = await runPromiseExit(
              handler(validated.value, {
                error: (type, message) => ({
                  message,
                  type,
                }),
              })
            );

            if (Exit.isFailure(exit)) {
              throw Cause.squash(exit.cause);
            }

            return structuredClone(exit.value);
          },
        ])
      ),
  };

  return {
    ...fake,
    /** What this activation was built from, so `reload` can build its successor the same way. */
    built: { commandsLayer, deny, dir, existing, ids: tag, run },
    client,
    scope,
    sealOf,
    /** The host world this activation shares with any reload of it. */
    world: host,
  };
};

/** One activation of the plugin over the fake host. */
export type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * Reloads activation `h` as OpenCode does: a new activation over the same directory, session ids, host world, and state
 * root takes its place, and the old one's scope closes. By default the old one closes first. With `overlap`, the new one
 * is built while the old one still runs, and the old scope closes after: two module activations alive at once, as an
 * overlapping location reload leaves them.
 */
export const reload = async (h: Harness, overlap = false) => {
  const { commandsLayer, deny, dir, existing, ids, run } = h.built;
  const retire = () => run(Scope.close(h.scope, Exit.void));

  const rebuild = () =>
    harness(
      dir,
      ids,
      run,
      deny,
      existing,
      commandsLayer,
      plugin.effect,
      h.world
    );

  if (!overlap) {
    await retire();

    return rebuild();
  }

  const successor = await rebuild();
  await retire();

  return successor;
};

/**
 * Two Location activations in one process, as OpenCode runs one per worktree: each has its own directory, event stream,
 * tools, and hooks, and both share the state root and the host world: storage, instruction entries, the inbox, and
 * session records. Their session ids differ, as real ones do.
 */
export const twoLocations = async (first: string, second: string) => ({
  first: await harness(first),
  second: await harness(second),
});
