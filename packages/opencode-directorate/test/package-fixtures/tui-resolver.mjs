import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import path from "node:path";

import { Rpc } from "@opencode/plugin/rpc";
import * as effect from "effect";

const [specifier, mode] = process.argv.slice(2);
const layers = { "@opencode/plugin/rpc": { Rpc }, effect };

const root = path.join(
  import.meta.dirname,
  "node_modules/@rc312/opencode-directorate"
);

const inside = (filename) => filename.startsWith(`${root}${path.sep}`);

if (mode !== "plain") {
  // OpenCode v2.4.4's opencode-compat hook serves host modules and calls back
  // into Bun.resolveSync for imports inside an approved package. Fail at the
  // raw alias that used to wedge that reentrant path instead of hanging here.
  let resolving = false;
  Bun.plugin({
    name: "simulate-opencode-2.4.4-resolver",
    setup(build) {
      for (const [name, exports] of Object.entries(layers)) {
        build.module(name, () => ({ exports, loader: "object" }));
      }

      build.onResolve({ filter: /.*/u }, ({ importer, path: target }) => {
        if (
          !importer ||
          !inside(importer) ||
          resolving ||
          Object.hasOwn(layers, target) ||
          isBuiltin(target)
        ) {
          return;
        }

        if (target.startsWith("#")) {
          throw new Error(`TUI_RESOLVER_RAW_IMPORT ${target}`);
        }

        resolving = true;

        try {
          const resolved = Bun.resolveSync(target, path.dirname(importer));
          assert.ok(
            inside(resolved),
            `import escapes the approved package: ${target}`
          );
        } finally {
          resolving = false;
        }
      });
    },
  });
}

const { default: plugin } = await import(specifier);

if (mode === "plain") {
  assert.equal(plugin.id, "unbundled-fixture");
  process.stdout.write("plain alias resolved\n");
} else {
  const commands = [];
  const location = { directory: import.meta.dirname };
  const choices = ["Global Charter", "Default profile", "deep-audit", "Save"];
  const notices = [];
  let writes = 0;

  await plugin.setup({
    client: {
      rpc: ({ id }) => {
        assert.equal(id, "directorate");

        return {
          settings: async (input, at) => {
            assert.equal(input, undefined);
            assert.deepEqual(at, { location });

            return await Promise.resolve({
              effective: "standard",
              files: { global: "/fixture/directorate.json" },
              global: {},
              models: [],
              project: {},
            });
          },
          write: async (input, at) => {
            assert.deepEqual(at, { location });
            assert.deepEqual(input.previous, {});
            assert.equal(input.scope, "global");
            assert.equal(input.settings.default_profile, "deep-audit");
            assert.deepEqual(Object.keys(input.settings.profiles).toSorted(), [
              "deep-audit",
              "iterate",
              "standard",
            ]);
            writes += 1;

            return await Promise.resolve({
              effective: "deep-audit",
              path: "/fixture/directorate.json",
              removed: false,
            });
          },
        };
      },
    },
    keymap: { layer: (factory) => commands.push(...factory().commands) },
    location,
    ui: {
      dialog: {
        alert: ({ message }) => assert.fail(message),
        select: async ({ options }) => {
          const title = choices.shift();
          const chosen = options.find((option) => option.title === title);
          assert.ok(chosen, `expected dialog option ${title}`);

          return await Promise.resolve(chosen.value);
        },
      },
      format: { path: (value) => value },
      toast: { show: (notice) => notices.push(notice) },
    },
  });
  process.stdout.write("plugin setup completed\n");

  const command = commands.find(
    ({ slash }) => slash?.name === "directorate-configure"
  );

  assert.ok(command);
  process.stdout.write("/directorate-configure registered\n");

  await command.run();
  assert.deepEqual(choices, []);
  assert.equal(writes, 1);
  assert.deepEqual(
    notices.map(({ variant }) => variant),
    ["success"]
  );
  process.stdout.write("settings interaction saved\n");
}
