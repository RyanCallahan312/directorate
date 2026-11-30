import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  ciScripts,
  filingReplayScript,
  generateCorpus,
  sensitivityCount,
  sensitivitySeed,
} from "../packages/opencode-directorate/test/blackbox/corpus.ts";
import {
  decodeRunRequest,
  hashScript,
} from "../packages/opencode-directorate/test/blackbox/script.ts";
import { decodeReplayEnvelope } from "../packages/opencode-directorate/tools/oracle-schema.ts";
import {
  assertFreshReplayKilled,
  freshReplayControl,
  originalControls,
  originalGuardEvidence,
  RestorationError,
  withMutation,
} from "./oracle-admission.ts";
import { runPair, stageDriver } from "./oracle-run.ts";
import { withRevision } from "./revision.ts";

const options = parseArgs({
  options: {
    admit: { type: "boolean" },
    "base-base": { type: "boolean" },
    ci: { type: "boolean" },
    deep: { type: "boolean" },
    only: { type: "string" },
    replay: { type: "string" },
    seed: { type: "string" },
  },
}).values;

const admit = options.admit === true;
const deep = options.deep === true;
const baseBase = options["base-base"] === true;
const { only, replay } = options;

const ci = !admit && !deep && replay === undefined;

if (
  [admit, deep, options.ci === true, replay !== undefined].filter(Boolean)
    .length > 1 ||
  (options.seed !== undefined && !deep) ||
  (only !== undefined && !admit && replay === undefined) ||
  (baseBase && (admit || only !== undefined))
) {
  throw new Error(
    "Usage: node tools/oracle.ts [--ci | --deep [--seed N] | --admit [--only ID] | --replay FILE [--only ID]] [--base-base]"
  );
}

const repoRoot = path.resolve(import.meta.dirname, "..");
const packageRoot = path.join(repoRoot, "packages/opencode-directorate");

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repoRoot, encoding: "utf-8" }).trim();

const candidate = {
  commit: git("rev-parse", "HEAD"),
  entry: pathToFileURL(path.join(packageRoot, "src/index.ts")),
  packageRoot,
  workingTree: git("status", "--porcelain") === "" ? "clean" : "changed",
} satisfies Parameters<typeof runPair>[1];

const controller = new AbortController();

const signal = AbortSignal.any([
  controller.signal,
  AbortSignal.timeout(ci ? 120_000 : 45 * 60_000),
]);

let interrupted: number | undefined;

const interrupt = (event: NodeJS.Signals) => {
  interrupted ??= event === "SIGINT" ? 130 : 143;
  controller.abort(new Error(`Oracle interrupted by ${event}`));
};

const pinned = {
  mode: "installed",
  ref: "refs/tags/sem-base",
  repoRoot,
  signal,
} as const;

type Side = Parameters<typeof runPair>[0];

type PairResult = Awaited<ReturnType<typeof runPair>>;

const selected = async (base: Side) => {
  const original = await originalControls(base.packageRoot);

  if (only === undefined) {
    return original;
  }

  const control = [...original, freshReplayControl].find(
    ({ id }) => id === only
  );

  if (control === undefined) {
    throw new Error(`Unknown oracle control: ${only}`);
  }

  return [control];
};

const emit = <Value>(value: Value) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

const output = (
  base: Side,
  other: Side,
  result: PairResult,
  seed?: number,
  control?: string
) => ({
  code: result.difference === undefined ? 0 : 1,
  evidence: {
    base: base.commit,
    candidate: other.workingTree === "changed" ? undefined : other.commit,
    candidateHead: other.workingTree === undefined ? undefined : other.commit,
    candidateTree: other.workingTree,
    control,
    corpusHash: result.corpusHash,
    count: result.count,
    difference: result.difference?.difference,
    filing: result.difference?.filing,
    op: result.difference === undefined ? "equal" : "difference",
    pids: result.pids,
    request: result.difference?.request,
    seed,
  },
});

const admission = async (base: Side, mutant: Side) => {
  const chosen = await selected(base);
  const originals = chosen.filter(({ id }) => id !== freshReplayControl.id);

  const guards =
    originals.length > 0
      ? await originalGuardEvidence(base.packageRoot, originals, signal)
      : new Map<string, never>();

  await Promise.all([
    stageDriver(candidate, base),
    stageDriver(candidate, mutant),
  ]);

  const predecessor = ciScripts.find((script) => script !== filingReplayScript);

  if (predecessor === undefined) {
    throw new Error("Missing stateful batch-isolation predecessor");
  }

  const isolation = await runPair(base, mutant, [filingReplayScript], signal, {
    predecessor,
  });

  if (isolation.difference !== undefined) {
    throw new Error("Filing replay differs after a stateful predecessor", {
      cause: isolation.difference,
    });
  }

  emit({
    base: base.commit,
    corpusHash: isolation.corpusHash,
    count: isolation.count,
    op: "isolated",
    pids: isolation.pids,
    predecessorHash: hashScript(predecessor),
  });

  const seed = sensitivitySeed;

  const scripts =
    only === freshReplayControl.id
      ? [filingReplayScript]
      : generateCorpus(seed, sensitivityCount);

  const clean = await runPair(base, mutant, scripts, signal);

  if (clean.difference !== undefined) {
    throw new Error("Sensitivity corpus differs on pristine base/base", {
      cause: clean.difference,
    });
  }

  emit({
    base: base.commit,
    corpusHash: clean.corpusHash,
    count: clean.count,
    guardsBaseline: guards.size === 86 ? "passed" : undefined,
    op: "sensitivity-baseline",
    pids: clean.pids,
    seed,
  });

  let killed = 0;
  let survived = 0;
  let invalid = 0;

  for await (const control of only === undefined
    ? [...chosen, freshReplayControl]
    : chosen) {
    signal.throwIfAborted();

    const purposeBuilt = control.id === freshReplayControl.id;
    const guard = guards.get(control.id);
    let restored: true | undefined;

    try {
      const result = await withMutation(
        mutant.packageRoot,
        control,
        () =>
          runPair(
            base,
            mutant,
            purposeBuilt ? [filingReplayScript] : scripts,
            AbortSignal.any([signal, AbortSignal.timeout(120_000)])
          ),
        () => {
          restored = true;
        }
      );

      if (purposeBuilt) {
        assertFreshReplayKilled(result.difference);
      } else if (result.difference === undefined) {
        survived += 1;
      } else {
        killed += 1;
      }

      emit({
        base: base.commit,
        control: control.id,
        corpusHash: result.corpusHash,
        count: result.count,
        difference: result.difference?.difference,
        filing: result.difference?.filing,
        guard,
        op: result.difference === undefined ? "survived" : "killed",
        pids: result.pids,
        request: result.difference?.request,
        restored,
      });
    } catch (error) {
      if (error instanceof RestorationError) {
        throw error;
      }

      signal.throwIfAborted();
      invalid += 1;
      emit({
        base: base.commit,
        control: control.id,
        detail: String(error),
        guard,
        op: "invalid",
        restored,
      });
    }
  }

  return {
    code: invalid === 0 ? 0 : 2,
    evidence: {
      base: base.commit,
      invalid,
      killed,
      op: "sensitivity-complete",
      survived,
    },
  };
};

const scriptBatch = async () => {
  if (replay !== undefined) {
    const wire = decodeReplayEnvelope(await readFile(replay, "utf-8"));

    const { script } = decodeRunRequest(wire.request ?? wire);

    return { scripts: [script] };
  }

  if (deep) {
    const seed =
      options.seed === undefined
        ? randomBytes(6).readUIntBE(0, 6)
        : Number(options.seed);

    return { scripts: generateCorpus(seed, 2000), seed };
  }

  return { scripts: ciScripts };
};

const main = () =>
  withRevision(pinned, async (base) => {
    if (admit) {
      return withRevision(pinned, (other) => admission(base, other));
    }

    const { scripts, seed } = await scriptBatch();

    if (seed !== undefined) {
      emit({ base: base.commit, op: "deep-start", seed });
    }

    await stageDriver(candidate, base);

    if (baseBase || only !== undefined) {
      return withRevision(pinned, async (other) => {
        await stageDriver(candidate, other);

        if (only === undefined) {
          return output(
            base,
            other,
            await runPair(base, other, scripts, signal, {
              diagnose: (details) =>
                emit({ ...details, op: "invalid-pair", seed }),
              stopOnDifference: deep,
            }),
            seed
          );
        }

        const [control] = await selected(base);

        if (control === undefined) {
          throw new Error("No replay control was selected");
        }

        const result = await withMutation(other.packageRoot, control, () =>
          runPair(base, other, scripts, signal)
        );

        return output(base, other, result, seed, control.id);
      });
    }

    const setupMs = Math.round(performance.now());

    const result = output(
      base,
      candidate,
      await runPair(base, candidate, scripts, signal, {
        diagnose: (details) => emit({ ...details, op: "invalid-pair", seed }),
      }),
      seed
    );

    return {
      ...result,
      setupMs,
      throughComparisonMs: Math.round(performance.now()),
    };
  });

process.on("SIGINT", interrupt);

process.on("SIGTERM", interrupt);

try {
  const result = await main();

  signal.throwIfAborted();

  const elapsedMs = Math.ceil(performance.now());

  const timing =
    "throughComparisonMs" in result && result.throughComparisonMs !== undefined
      ? {
          cleanupMs: elapsedMs - result.throughComparisonMs,
          comparisonMs: result.throughComparisonMs - result.setupMs,
          setupMs: result.setupMs,
        }
      : undefined;

  emit({ ...result.evidence, elapsedMs, timing });
  process.exitCode = result.code;
} catch (error) {
  console.error(error);
  process.exitCode = interrupted ?? 2;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
