import assert from "node:assert/strict";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import { API } from "typescript/unstable/sync";

const watch = (api) => once(api.client.channel.child, "close");

const failPipeClose = async () => {
  const healthy = new API();
  const healthyExit = watch(healthy);

  try {
    healthy.parseConfigFile(
      fileURLToPath(new URL("../../tsconfig.json", import.meta.url))
    );

    const broken = new API();
    const brokenExit = watch(broken);

    try {
      const { channel } = broken.client;
      const fd = channel.pipeFd ?? openSync(import.meta.filename, "r");

      // Exercise the named-pipe branch on POSIX too, using a real EBADF.
      closeSync(fd);
      channel.pipeFd = fd;
      assert.throws(() => broken.close(), { code: "EBADF" });
      assert.equal(channel.pipeFd, undefined);
    } finally {
      broken.close();
    }

    const result = await brokenExit;

    // On Windows, closing the real pipe above can let the child finish first.
    assert.deepEqual(
      result,
      process.platform === "win32" && result[0] === 0
        ? [0, null]
        : [null, "SIGKILL"]
    );
  } finally {
    healthy.close();
  }

  assert.deepEqual(await healthyExit, [0, null]);
  process.stdout.write("original EBADF propagated; both children reaped\n");
};

const drain = (input) => {
  input.once("end", () => {
    process.stderr.write("fixture received EOF\n");
  });
  input.resume();
};

const ignoreEof = () => {
  const pipe = process.argv.at(4);

  if (pipe === undefined) {
    drain(process.stdin);
  } else {
    createServer(drain).listen(pipe);
  }

  // Bound the fixture itself if the caller's shutdown watchdog regresses.
  setTimeout(() => process.exit(7), 10_000);
};

const closeStuckProcess = async () => {
  const { SyncRpcChannel } = await import(
    new URL(
      "../syncChannel.js",
      import.meta.resolve("typescript/unstable/sync")
    ).href
  );

  const channel = new SyncRpcChannel(process.execPath, [
    import.meta.filename,
    "ignore-eof",
  ]);

  const exited = once(channel.child, "close");

  channel.close();
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  process.stdout.write("stuck child reaped\n");
};

const [mode] = process.argv.slice(2);

if (mode === "fd-error") {
  await failPipeClose();
} else if (mode === "ignore-eof") {
  ignoreEof();
} else {
  assert.equal(mode, "stuck");
  await closeStuckProcess();
}
