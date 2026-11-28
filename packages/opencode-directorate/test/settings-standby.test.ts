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
import { afterEach, test } from "node:test";

import { Effect, Function } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { LEASE_FILE } from "../src/records/lease.ts";
import { isolatedEnv } from "./env.ts";
import {
  DirectorateRpc,
  globalSettings,
  harness,
  present,
  repo,
  settled,
  state,
} from "./harness.ts";
import type { Harness } from "./harness.ts";
import { runPromise, verifyLogs } from "./logs.ts";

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
    const file = path.join(root, LEASE_FILE);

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
    rmSync(path.join(root, LEASE_FILE), { force: true });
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

test("a standby server's settings RPC refuses to read or write, naming the lease holder, and leaves the file untouched", () =>
  onTestClock(async (load) => {
    mkdirSync(path.dirname(globalSettings), { recursive: true });
    writeFileSync(globalSettings, '{\n  "mode": "full"\n}\n');
    const before = readFileSync(globalSettings, "utf-8");

    plantForeign(Date.now());

    const standby = await load(repo());
    const rpc = standby.client.rpc(DirectorateRpc);

    await assert.rejects(
      present(rpc.write)({
        previous: { mode: "full" },
        scope: "global",
        settings: { mode: "code-quality" },
      }),
      { message: elsewhere, type: "rejected" }
    );
    await assert.rejects(present(rpc.settings)(Function.constUndefined()), {
      message: elsewhere,
      type: "rejected",
    });

    assert.equal(
      readFileSync(globalSettings, "utf-8"),
      before,
      "the standby server did not write the shared settings"
    );
  }));
