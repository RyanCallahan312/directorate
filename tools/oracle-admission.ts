import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { Control } from "../packages/opencode-directorate/tools/oracle-schema.ts";
import { decodeCatalog } from "../packages/opencode-directorate/tools/oracle-schema.ts";
import type { Difference } from "./oracle-run.ts";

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

export const assertFreshReplayKilled = (witness: Difference | undefined) => {
  const { base = [], candidate = [] } = witness?.filing ?? {};
  const [first, , replay] = candidate;
  const literal = "msg_b76daa800001pbHBJnQZD8kspC";

  if (
    witness?.difference.reason !==
      "candidate: filing replay requires two raw attempts with the same ID and one admission" ||
    base.map(({ phase }) => phase).join(",") !== "attempt,admitted,attempt" ||
    base.some(({ id }) => id !== literal) ||
    candidate.map(({ phase }) => phase).join(",") !==
      "attempt,admitted,attempt,admitted" ||
    first === undefined ||
    replay === undefined ||
    first.id === replay.id ||
    !first.id ||
    !replay.id ||
    candidate[1]?.id !== first.id ||
    candidate[3]?.id !== replay.id ||
    [...base, ...candidate].some(
      ({ at, seal }) =>
        at !== "2026-01-01T00:00:00.000Z" ||
        seal !== "directorate-20260101000000-c0c0c0"
    )
  ) {
    throw new Error(
      "Fresh-on-replay mutant did not fail the raw filing witness",
      {
        cause: witness,
      }
    );
  }
};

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

export class RestorationError extends Error {
  override readonly name = "RestorationError";
}

const restoreOriginals = async (
  id: string,
  originals: ReadonlyMap<string, Buffer>
) => {
  const writes = await Promise.allSettled(
    Array.from(originals, ([file, bytes]) => writeFile(file, bytes))
  );

  const checks = await Promise.allSettled(
    Array.from(originals, async ([file, bytes]) => {
      const restored = await readFile(file);

      if (!restored.equals(bytes)) {
        throw new Error(`Restored bytes differ: ${file}`);
      }
    })
  );

  const failure = [...writes, ...checks].find(
    (result) => result.status === "rejected"
  );

  if (failure !== undefined) {
    throw new RestorationError(`${id}: could not restore original bytes`, {
      cause: failure.reason,
    });
  }
};

/** Mutate only a private installed worktree. Restore original bytes after the child has been reaped. */
export const withMutation = async <A>(
  packageRoot: string,
  control: Control,
  use: () => Promise<A>,
  restored?: () => void
): Promise<A> => {
  const files = new Set(
    control.edits.map(({ file }) => path.join(packageRoot, file))
  );

  const originals = new Map(
    await Promise.all(
      Array.from(files, async (file) => [file, await readFile(file)] as const)
    )
  );

  const replacements = new Map<string, string>();

  for (const edit of control.edits) {
    const file = path.join(packageRoot, edit.file);

    const input =
      replacements.get(file) ?? originals.get(file)?.toString("utf-8");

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
    await restoreOriginals(control.id, originals);
    restored?.();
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
