import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { Schema } from "effect";

const Edit = Schema.Struct({
  file: Schema.String.check(
    Schema.isPattern(/^src\/(?:[\w-]+\/)*[\w-]+\.ts$/u)
  ),
  find: Schema.Union([
    Schema.String.check(Schema.isMinLength(1)),
    Schema.instanceOf(RegExp),
  ]),
  replace: Schema.String,
});

const ControlSchema = Schema.Struct({
  edits: Schema.Array(Edit).check(Schema.isMinLength(1)),
  guards: Schema.Array(
    Schema.Struct({ file: Schema.String, title: Schema.String })
  ),
  id: Schema.String,
});

type Control = typeof ControlSchema.Type;

const decodeCatalog = Schema.decodeUnknownSync(
  Schema.Struct({ controls: Schema.Array(ControlSchema) })
);

export const freshReplayControl = {
  edits: [
    {
      file: "src/feature/report/filing.ts",
      find: /return SessionMessage\.ID\.make\(`msg_\$\{time\}\$\{random\}`\);/u,
      replace: "return SessionMessage.ID.create();",
    },
  ],
  guards: [],
  id: "fresh-on-replay",
} satisfies Control;

export const originalControls = async (packageRoot: string) => {
  const catalog = pathToFileURL(
    path.join(packageRoot, "test/controls/catalog.ts")
  );

  const { controls } = decodeCatalog(await import(catalog.href));

  if (
    controls.length !== 86 ||
    new Set(controls.map(({ id }) => id)).size !== 86
  ) {
    throw new Error("Expected the 86 unique controls from sem-base");
  }

  return controls;
};

const occurrences = (text: string, find: string | RegExp) => {
  if (find instanceof RegExp) {
    return [
      ...text.matchAll(
        new RegExp(find.source, find.global ? find.flags : `${find.flags}g`)
      ),
    ].length;
  }

  return text.split(find).length - 1;
};

/** Mutate only a private installed worktree. Restore original bytes after the child has been reaped. */
export const withMutation = async <A>(
  packageRoot: string,
  control: Control,
  use: () => Promise<A>
): Promise<A> => {
  const files = new Set(
    control.edits.map(({ file }) => path.join(packageRoot, file))
  );

  const originals = new Map(
    await Promise.all(
      Array.from(
        files,
        async (file) => [file, await readFile(file, "utf-8")] as const
      )
    )
  );

  const replacements = new Map<string, string>();

  for (const edit of control.edits) {
    const file = path.join(packageRoot, edit.file);
    const input = replacements.get(file) ?? originals.get(file);

    if (input === undefined) {
      throw new Error(`${control.id}: missing mutation source ${edit.file}`);
    }

    const count = occurrences(input, edit.find);

    if (count !== 1) {
      throw new Error(
        `${control.id}: mutation matched ${count} times in ${edit.file}`
      );
    }

    replacements.set(file, input.replace(edit.find, edit.replace));
  }

  try {
    const installed = await Promise.allSettled(
      Array.from(replacements, ([file, text]) => writeFile(file, text))
    );

    for (const result of installed) {
      if (result.status === "rejected") {
        throw new Error(`${control.id}: could not write mutation`, {
          cause: result.reason,
        });
      }
    }

    return await use();
  } finally {
    await Promise.all(
      Array.from(originals, ([file, text]) => writeFile(file, text))
    );
  }
};

const execute = promisify(execFile);

export const originalGuardEvidence = async (
  packageRoot: string,
  controls: readonly Control[],
  signal: AbortSignal
) => {
  signal.throwIfAborted();

  const only =
    controls.length === 86
      ? ["--ci"]
      : ["--only", controls.map(({ id }) => id).join(",")];

  const scratch = await mkdtemp(
    path.resolve(packageRoot, "../../.oracle-guards-")
  );

  const running = execute(
    process.execPath,
    ["test/controls/run.ts", "--jobs", "8", ...only],
    {
      cwd: packageRoot,
      env: {
        ...process.env,
        NODE_OPTIONS: undefined,
        NODE_TEST_CONTEXT: undefined,
        TMPDIR: scratch,
      },
      maxBuffer: 1024 * 1024,
    }
  );

  // The original runner handles SIGTERM and reaps its own guard process groups.
  const abort = () => running.child.kill("SIGTERM");

  signal.addEventListener("abort", abort, { once: true });

  if (signal.aborted) {
    abort();
  }

  try {
    const { stdout } = await running;

    signal.throwIfAborted();

    const lines = stdout.split("\n");

    if (!lines.includes("Baseline: every guarding test passes unmutated.")) {
      throw new Error(
        "Original controls did not report a passing pristine baseline"
      );
    }

    return new Map(
      controls.map(({ guards, id }) => {
        const row = lines.find((line) => line.startsWith(`| ${id} |`));

        if (
          row === undefined ||
          !row.includes("| **caught** |") ||
          guards.length === 0 ||
          !guards.every(({ file, title }) =>
            row.includes(`\`${file}\`: "${title}"`)
          )
        ) {
          throw new Error(`Missing original named-guard evidence for ${id}`);
        }

        return [id, { guards, row }] as const;
      })
    );
  } finally {
    signal.removeEventListener("abort", abort);
    await rm(scratch, { force: true, recursive: true });
  }
};
