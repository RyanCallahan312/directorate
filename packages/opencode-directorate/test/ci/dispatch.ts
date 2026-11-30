import path from "node:path";
import { fileURLToPath } from "node:url";

export const dispatchPairMarker = "directorate-dispatch-pair.env";

// Unlike --conditions, --env-file is propagated by node:test but not allowed in NODE_OPTIONS.
export const dispatchPairArgument = process.execArgv.find(
  (arg) =>
    arg.startsWith("--env-file=") &&
    path.basename(arg.slice("--env-file=".length)) === dispatchPairMarker
);

export const dispatchFile = new URL(
  "../dispatch-settlement.property.test.ts",
  import.meta.url
);

export const dispatchTitle =
  "generated traces: every saved run changes only with evidence that belongs to it, and settles once it has that evidence";

export const isDispatchPair = () => {
  const [, entry] = process.argv;

  return (
    entry !== undefined &&
    path.resolve(entry) === fileURLToPath(dispatchFile) &&
    dispatchPairArgument !== undefined
  );
};

export const captureSatelliteOutput = () => {
  const prefix = Buffer.alloc(32 * 1024);
  let bytes = 0;
  let overflow = false;

  return {
    append(chunk: Buffer) {
      const copied = chunk.copy(prefix, bytes);
      bytes += copied;
      overflow ||= copied !== chunk.length;
    },
    read: () => ({
      overflow,
      text: prefix.toString("utf-8", 0, bytes),
    }),
  };
};

// The satellite's one native pass is already counted by the enclosing dispatch test.
// Anything beyond its TAP bookkeeping must surface as a failure, including diagnostics.
export const cleanSatelliteTap = (output: string) =>
  output
    .replace(/^ {2}duration_ms: \d+(?:\.\d+)?$/mu, "  duration_ms: duration")
    .replace(/^# duration_ms \d+(?:\.\d+)?$/mu, "# duration_ms duration") ===
  `TAP version 13
# Subtest: ${dispatchTitle}
ok 1 - ${dispatchTitle}
  ---
  duration_ms: duration
  type: 'test'
  ...
1..1
# tests 1
# suites 0
# pass 1
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms duration
`;
