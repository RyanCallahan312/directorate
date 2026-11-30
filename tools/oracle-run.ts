import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";

import { compareTraces } from "../packages/opencode-directorate/test/blackbox/compare.ts";
import type { TraceDifference } from "../packages/opencode-directorate/test/blackbox/compare.ts";
import { identity } from "../packages/opencode-directorate/test/blackbox/identity.ts";
import {
  decodeRunRequest,
  hashScript,
} from "../packages/opencode-directorate/test/blackbox/script.ts";
import type {
  RunRequest,
  Script,
} from "../packages/opencode-directorate/test/blackbox/script.ts";
import type {
  RawEvent,
  RawTrace,
} from "../packages/opencode-directorate/test/blackbox/trace.ts";
import { startBatch } from "./oracle-process.ts";
import {
  decodeRawTrace,
  observedShipReuse,
  validateCompletion,
} from "./oracle-trace.ts";

interface Side {
  readonly commit: string;
  readonly entry: URL;
  readonly packageRoot: string;
  readonly workingTree?: "clean" | "changed";
}

export interface Difference {
  readonly request: RunRequest;
  readonly difference: TraceDifference;
  readonly filing?: {
    readonly base: readonly NonNullable<RawEvent["filing"]>[];
    readonly candidate: readonly NonNullable<RawEvent["filing"]>[];
  };
}

interface PairDiagnostic {
  readonly request: RunRequest | undefined;
  readonly lastBaseRow: string | undefined;
  readonly lastCandidateRow: string | undefined;
  readonly error: string;
}

interface PairOptions {
  readonly predecessor?: Script;
  readonly diagnose?: (diagnostic: PairDiagnostic) => void;
  readonly stopOnDifference?: boolean;
}

const blackbox = "test/blackbox";

/** Stage only test-side driver sources, into the revision where its runtime dependencies resolve. */
export const stageDriver = (candidate: Side, target: Side) =>
  cp(
    path.join(candidate.packageRoot, blackbox),
    path.join(target.packageRoot, blackbox),
    {
      errorOnExist: true,
      force: false,
      recursive: true,
    }
  );

const requestsFor = (scripts: readonly Script[]): readonly RunRequest[] => {
  const hashes = new Set<string>();

  return scripts.map((script, seq) => {
    const scriptHash = hashScript(script);

    if (hashes.has(scriptHash)) {
      throw new Error(
        `Duplicate executable oracle script at index ${seq}: ${scriptHash}`
      );
    }

    hashes.add(scriptHash);

    return decodeRunRequest({ op: "run", script, scriptHash, seq });
  });
};

const launch = (
  side: Side,
  home: string,
  requests: readonly RunRequest[],
  signal: AbortSignal
) =>
  startBatch({
    args: [path.join(blackbox, "oracle-child.ts"), side.entry.href],
    cwd: side.packageRoot,
    env: {
      DIRECTORATE_SETTINGS: path.join(home, ".opencode/directorate.json"),
      DIRECTORATE_STATE_DIR: path.join(home, "state"),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: home,
      LANG: "C",
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
      OPENCODE_CONFIG_DIR: path.join(home, ".opencode"),
      PATH: process.env.PATH,
      TEMP: home,
      TMP: home,
      TMPDIR: home,
      TZ: "UTC",
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
    },
    hashes: requests.map(({ scriptHash }) => scriptHash),
    input: requests.map((request) => `${JSON.stringify(request)}\n`),
    signal,
  });

type Batch = ReturnType<typeof startBatch>;

const pairedRows = (left: Batch, right: Batch) => ({
  [Symbol.asyncIterator]() {
    return {
      async next() {
        const [a, b] = await Promise.all([left.rows.next(), right.rows.next()]);

        if (a.done && b.done) {
          return { done: true, value: undefined } as const;
        }

        if (a.done || b.done) {
          throw new Error("Oracle sides produced different numbers of results");
        }

        return { done: false, value: [a.value, b.value] } as const;
      },
    };
  },
});

const verifyTrace = (
  side: "base" | "candidate",
  script: Script,
  wire: Parameters<typeof decodeRawTrace>[0]
) => {
  try {
    const trace = decodeRawTrace(wire);

    validateCompletion(script, trace);

    return trace;
  } catch (error) {
    throw new Error(`Invalid ${side} trace for ${hashScript(script)}`, {
      cause: error,
    });
  }
};

const verifyRoots = (trace: RawTrace, home: string, seen: Set<string>) => {
  for (const root of [trace.roots.HOME, trace.roots.REPO, trace.roots.STATE]) {
    if (root === undefined || !path.isAbsolute(root)) {
      throw new Error("Oracle child omitted an absolute script-local root");
    }

    const absolute = path.resolve(root);

    if (!absolute.startsWith(`${home}${path.sep}`) || seen.has(absolute)) {
      throw new Error(
        `Oracle child reused or escaped its script-local roots: ${root}`
      );
    }

    seen.add(absolute);
  }
};

const filings = (trace: RawTrace) =>
  trace.events.flatMap(({ filing }) => (filing === undefined ? [] : [filing]));

const firstDifference = (
  request: RunRequest,
  difference: TraceDifference,
  base: RawTrace,
  candidate: RawTrace
): Difference => ({
  difference,
  ...(base.filingReplay && {
    filing: { base: filings(base), candidate: filings(candidate) },
  }),
  request,
});

const requireNoDeadLetters = (trace: RawTrace, scriptHash: string) => {
  if (trace.deadLetters !== 0) {
    throw new Error(
      `Invalid baseline for ${scriptHash}: ${trace.deadLetters} dead letters`
    );
  }
};

const compareObserved = (
  request: RunRequest,
  old: RawTrace,
  next: RawTrace
) => {
  requireNoDeadLetters(old, request.scriptHash);

  const found = compareTraces(old, next);

  if (found === undefined) {
    return;
  }

  const baseIssue = compareTraces(old, old);
  const candidateIdentities = identity(next);

  if (baseIssue !== undefined) {
    throw new Error(
      `Invalid baseline for ${request.scriptHash}: ${baseIssue.reason}`
    );
  }

  if ("error" in candidateIdentities) {
    const witnessed = observedShipReuse(old, next);

    if (witnessed !== undefined) {
      // Validate the remaining metadata and causal/witness invariants, not trace equality.
      const self = { ...next, freshIds: witnessed.unique };

      if (compareTraces(self, self) === undefined) {
        return firstDifference(request, witnessed.reuse, old, next);
      }
    }

    throw new Error(
      `Invalid candidate identity evidence for ${request.scriptHash}: ${candidateIdentities.error}`
    );
  }

  return firstDifference(request, found, old, next);
};

/** Differences stay provisional until both independent batches finish cleanly. */
export const runPair = async (
  base: Side,
  candidate: Side,
  scripts: readonly Script[],
  parentSignal: AbortSignal,
  { diagnose, predecessor, stopOnDifference = false }: PairOptions = {}
) => {
  const requests = requestsFor(scripts);

  const corpusHash = createHash("sha256")
    .update(requests.map(({ scriptHash }) => scriptHash).join("\n"))
    .digest("hex");

  const candidateRequests =
    predecessor === undefined
      ? requests
      : requestsFor([predecessor, ...scripts]);

  const scratch = await mkdtemp(
    path.join(await realpath(tmpdir()), "directorate-oracle-")
  );

  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, parentSignal]);

  let left: Batch | undefined;
  let right: Batch | undefined;
  let count = 0;
  let baseRow: string | undefined;
  let candidateRow: string | undefined;

  try {
    const homes = [
      path.join(scratch, "base"),
      path.join(scratch, "candidate"),
    ] as const;

    await Promise.all(homes.map((home) => mkdir(home)));
    left = launch(base, homes[0], requests, signal);
    right = launch(candidate, homes[1], candidateRequests, signal);

    const roots = new Set<string>();

    if (
      left.pid === undefined ||
      right.pid === undefined ||
      left.pid === right.pid
    ) {
      throw new Error("Oracle sides did not start independent processes");
    }

    if (predecessor !== undefined) {
      const first = await right.rows.next();

      if (first.done) {
        throw new Error("Oracle candidate did not complete its predecessor");
      }

      const trace = verifyTrace("candidate", predecessor, first.value.trace);

      verifyRoots(trace, homes[1], roots);
      requireNoDeadLetters(trace, first.value.scriptHash);

      const issue = compareTraces(trace, trace);

      if (issue !== undefined) {
        throw new Error(`Invalid isolation predecessor: ${issue.reason}`);
      }
    }

    let difference: Difference | undefined;

    for await (const [a, b] of pairedRows(left, right)) {
      const request = requests[count];

      baseRow = a.raw;
      candidateRow = b.raw;

      if (request === undefined) {
        throw new Error(`Unexpected comparison at sequence ${count}`);
      }

      const old = verifyTrace("base", request.script, a.trace);
      const next = verifyTrace("candidate", request.script, b.trace);

      verifyRoots(old, homes[0], roots);
      verifyRoots(next, homes[1], roots);

      const found = compareObserved(request, old, next);

      if (found !== undefined) {
        difference ??= found;

        if (stopOnDifference) {
          throw new Error(
            "Base/base differs; unfinished batch is not admission evidence",
            { cause: difference }
          );
        }
      }

      count += 1;
    }

    signal.throwIfAborted();

    return {
      corpusHash,
      count,
      difference,
      pids: [left.pid, right.pid] as const,
    };
  } catch (error) {
    diagnose?.({
      error: inspect(error, {
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
      }),
      lastBaseRow: baseRow,
      lastCandidateRow: candidateRow,
      request: requests[count] ?? requests.at(-1),
    });
    throw error;
  } finally {
    controller.abort();
    await Promise.all([left?.closed, right?.closed]);
    await rm(scratch, { force: true, recursive: true });
  }
};
