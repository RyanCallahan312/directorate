import { afterEach, test } from "bun:test";
// The settings RPC on a server that does not hold the lease: like every tool and command, /directorate-configure's
// read and write are refused there, naming the server that holds it, and the shared settings file is left untouched.
import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

import type { Context as GuiContext } from "@opencode/plugin/gui";
import type { Plugin as TuiPlugin } from "@opencode/plugin/tui";
import { Effect, Function } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { configureInGui } from "../../src/gui.ts";
import tuiPlugin from "../../src/tui.ts";
import { isolatedEnv } from "../env.ts";
import {
  DirectorateRpc,
  globalSettings,
  harness,
  present,
  repo,
  settled,
  state,
} from "../harness.ts";
import type { Harness } from "../harness.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { leaseFileAt } from "../process-claims.ts";

afterEach(verifyLogs);

/** Every root the server lease covers: the default root, then the state root. */
const leaseRoots = [
  path.join(
    isolatedEnv(state, globalSettings).XDG_STATE_HOME,
    "opencode-directorate"
  ),
  state,
];

/** The server holding the lease: a live process on this host other than this one (the test runner that started it). */
const holder = process.ppid;

/** Places the holder's lease in every covered root, freshly heartbeaten. */
const plantForeign = (at: number) => {
  for (const root of leaseRoots) {
    const file = leaseFileAt(root);

    mkdirSync(root, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        acquiredAt: at,
        host: hostname(),
        pid: holder,
        token: `planted-${holder}`,
      })
    );
    utimesSync(file, new Date(at), new Date(at));
  }
};

afterEach(() => {
  for (const root of leaseRoots) {
    rmSync(leaseFileAt(root), { force: true });
  }
});

/** Runs `body` on a test clock, with a loader that boots the plugin and settles it. */
const onTestClock = (
  body: (load: (dir: string) => Promise<Harness>) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(effect);

      const adjust = (duration: Duration.Input) =>
        run(TestClock.adjust(duration));

      yield* Effect.promise(() =>
        body(async (dir) => {
          const loaded = await harness(dir, undefined, run);
          await settled(adjust);

          return loaded;
        })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

const elsewhere = new RegExp(
  `already running in OpenCode server process ${holder}\\b`,
  "u"
);

test("[case:standby-settings-rpc] a standby server's settings RPC refuses to read or write, naming the lease holder, and leaves the file untouched", () =>
  onTestClock(async (load) => {
    mkdirSync(path.dirname(globalSettings), { recursive: true });
    writeFileSync(globalSettings, '{\n  "mode": "full"\n}\n');
    const before = readFileSync(globalSettings, "utf-8");

    plantForeign(Date.now());

    const standby = await load(repo());
    const rpc = standby.client.rpc(DirectorateRpc);

    const [write] = await Promise.allSettled([
      present(rpc["write"])({
        previous: { mode: "full" },
        scope: "global",
        settings: { mode: "code-quality" },
      }),
    ]);

    assert.equal(
      write.status,
      "rejected",
      "[assert:standby-settings-write-refused] a standby server's settings RPC refuses to save, naming the holder"
    );
    assert.throws(
      () => {
        throw write.reason;
      },
      { message: elsewhere, type: "rejected" }
    );
    await assert.rejects(present(rpc["settings"])(Function.constUndefined()), {
      message: elsewhere,
      type: "rejected",
    });

    assert.equal(
      readFileSync(globalSettings, "utf-8"),
      before,
      "the standby server did not write the shared settings"
    );
  }));

test("on a standby server, /directorate-configure tells the user which server holds the lease, in the TUI and in Desktop", () =>
  onTestClock(async (load) => {
    plantForeign(Date.now());

    const standby = await load(repo());
    const dir = repo();
    const shown: string[] = [];
    const commands: { readonly run: () => Promise<void> }[] = [];

    // The TUI runs the walk from the command its keymap layer registers.
    // SAFETY: the TUI part reaches only the client, the location, the keymap, and the alert dialog here.
    tuiPlugin.setup(
      Object.assign(Object.create(null) as TuiPlugin.Context, {
        client: standby.client,
        keymap: {
          layer: (factory: () => { readonly commands: typeof commands }) => {
            commands.push(...factory().commands);
          },
        },
        location: { directory: dir },
        ui: {
          dialog: {
            alert: ({ message }: { readonly message: string }) => {
              shown.push(`tui: ${message}`);

              return Promise.resolve();
            },
          },
          format: { path: (p: string) => p },
        },
      })
    );
    await present(commands[0]).run();

    // Desktop runs the same walk on the open session's server.
    // SAFETY: the GUI part reaches only the session's server client, the alert dialog, and the signal here.
    await configureInGui(
      Object.assign(Object.create(null) as GuiContext, {
        dialogs: {
          alert: ({ description }: { readonly description: string }) => {
            shown.push(`gui: ${description}`);

            return Promise.resolve();
          },
        },
        sessions: {
          current: () => ({
            location: { directory: dir },
            server: { client: standby.client },
          }),
        },
        signal: new AbortController().signal,
      })
    );

    assert.equal(shown.length, 2, "each app showed one alert");
    assert.match(present(shown[0]), /^tui: /u);
    assert.match(present(shown[0]), elsewhere);
    assert.match(present(shown[1]), /^gui: /u);
    assert.match(present(shown[1]), elsewhere);
  }));
