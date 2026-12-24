import { afterEach, test } from "bun:test";
// The settings RPC on a server that does not hold the lease: like every tool and command, /directorate-configure's
// read and write are refused there, naming the server that holds it, and the shared settings file is left untouched.
import assert from "node:assert/strict";

import type { Context as GuiContext } from "@opencode/plugin/gui";
import type { Plugin as TuiPlugin } from "@opencode/plugin/tui";
import { fromPartial } from "@total-typescript/shoehorn";
import { Clock, Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { configureInGui } from "../../src/gui.ts";
import { ProcessIdentity } from "../../src/platform/process-identity.ts";
import tuiPlugin from "../../src/tui.ts";
import { runScoped, scopedTest } from "../effect-test.ts";
import type { TestPlatformServices } from "../effect-test.ts";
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
import { verifyLogs } from "../logs.ts";
import { leaseFileAt } from "../process-claims.ts";

afterEach(verifyLogs);

/** Every root the server lease covers: the default root, then the state root. */
const leaseRoots = Path.Path.pipe(
  Effect.map((path) => [
    path.join(
      isolatedEnv(state, globalSettings).XDG_STATE_HOME,
      "opencode-directorate"
    ),
    state,
  ])
);

/** The server holding the lease: a live process on this host other than this one (the test runner that started it). */
const holder = process.ppid;

/** Places the holder's lease in every covered root, freshly heartbeaten. */
const plantForeign = Effect.gen(function* plantForeign() {
  const fs = yield* FileSystem.FileSystem;
  const { host } = yield* ProcessIdentity;
  const at = yield* TestClock.withLive(Clock.currentTimeMillis);

  for (const root of yield* leaseRoots) {
    const file = leaseFileAt(root);

    yield* fs.makeDirectory(root, { recursive: true });
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        acquiredAt: at,
        host,
        pid: holder,
        token: `planted-${holder}`,
      })
    );
    yield* fs.utimes(file, new Date(at), new Date(at));
  }
});

afterEach(
  scopedTest(function* removeForeign() {
    const fs = yield* FileSystem.FileSystem;

    for (const root of yield* leaseRoots) {
      yield* fs.remove(leaseFileAt(root), { force: true });
    }
  })
);

/** Runs `body` on a test clock, with a loader that boots the plugin and settles it. */
const onTestClock = async <BodyError>(
  body: (
    load: (dir: string) => Promise<Harness>
  ) => Effect.Effect<void, BodyError, TestPlatformServices>
) => {
  await runScoped(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(
        yield* TestClock.withLive(Clock.currentTimeMillis)
      );
      const context = yield* Effect.context();

      const run = async <A, E>(effect: Effect.Effect<A, E>) =>
        await Effect.runPromiseWith(context)(effect);

      const adjust = async (duration: Duration.Input) => {
        await run(TestClock.adjust(duration));
      };

      yield* body(async (dir) => {
        const loaded = await harness(dir, undefined, run);
        await settled(adjust);

        return loaded;
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
};

const elsewhere = new RegExp(
  `already running in OpenCode server process ${holder}\\b`,
  "u"
);

test("[case:standby-settings-rpc] a standby server's settings RPC refuses to read or write, naming the lease holder, and leaves the file untouched", async () => {
  await onTestClock(
    Effect.fnUntraced(function* refusesSettingsRpc(load) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(globalSettings), {
        recursive: true,
      });
      yield* fs.writeFileString(
        globalSettings,
        '{\n  "mode": "deep-audit"\n}\n'
      );
      const before = yield* fs.readFileString(globalSettings);

      yield* plantForeign;

      const standby = yield* Effect.promise(async () => await load(repo()));
      const rpc = standby.client.rpc(DirectorateRpc);

      const [write] = yield* Effect.promise(
        async () =>
          await Promise.allSettled([
            present(rpc["write"])({
              previous: { mode: "deep-audit" },
              scope: "global",
              settings: { mode: "standard" },
            }),
          ])
      );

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
      yield* Effect.promise(async () => {
        await assert.rejects(present(rpc["settings"])(undefined), {
          message: elsewhere,
          type: "rejected",
        });
      });

      assert.equal(
        yield* fs.readFileString(globalSettings),
        before,
        "the standby server did not write the shared settings"
      );
    })
  );
});

test("on a standby server, /directorate-configure tells the user which server holds the lease, in the TUI and in Desktop", async () => {
  await onTestClock(
    Effect.fnUntraced(function* showsLeaseHolder(load) {
      yield* plantForeign;

      const standby = yield* Effect.promise(async () => await load(repo()));
      const dir = repo();
      const shown: string[] = [];
      const commands: { readonly run: () => Promise<void> }[] = [];

      // The TUI runs the walk from the command its keymap layer registers.
      // SAFETY: the TUI part reaches only the client, the location, the keymap, and the alert dialog here.
      assert.equal(
        tuiPlugin.setup(
          Object.assign(
            fromPartial<TuiPlugin.Context>({
              keymap: {
                layer: (
                  factory: () => { readonly commands: typeof commands }
                ) => {
                  commands.push(...factory().commands);
                },
              },
              location: { directory: dir },
              ui: {
                dialog: {
                  alert: async ({ message }: { readonly message: string }) => {
                    shown.push(`tui: ${message}`);

                    await Promise.resolve();
                  },
                },
                format: { path: (p: string) => p },
              },
            }),
            { client: standby.client }
          )
        ),
        undefined
      );
      yield* Effect.promise(async () => {
        await present(commands[0]).run();
      });

      // Desktop runs the same walk on the open session's server.
      // SAFETY: the GUI part reaches only the session's server client, the alert dialog, and the signal here.
      yield* Effect.promise(async () => {
        await configureInGui(
          fromPartial<GuiContext>({
            dialogs: {
              alert: async ({
                description,
              }: {
                readonly description: string;
              }) => {
                shown.push(`gui: ${description}`);

                await Promise.resolve();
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
      });

      assert.equal(shown.length, 2, "each app showed one alert");
      assert.match(present(shown[0]), /^tui: /u);
      assert.match(present(shown[0]), elsewhere);
      assert.match(present(shown[1]), /^gui: /u);
      assert.match(present(shown[1]), elsewhere);
    })
  );
});
