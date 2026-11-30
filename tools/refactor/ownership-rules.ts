export type Lane =
  | "W1-a"
  | "W1-b"
  | "W1-c"
  | "W1-d"
  | "W1-e"
  | "W1-f"
  | "W1-g"
  | "W2-a"
  | "W2-b"
  | "W2-c"
  | "W2-d"
  | "W2-e"
  | "W3-a"
  | "W3-b";

export type Owner = Lane | "orchestrator";

const SOURCE: ReadonlyMap<Owner, RegExp> = new Map<Owner, RegExp>([
  [
    "orchestrator",
    /^(?:AGENTS\.md|platform\/platform\.ts|workflow\/review\/review\.ts|workflow\/ship\/ship\.ts|statecharts\/(?:README\.md|build\.py|index\.html|walkthrough\.html\.in))$/u,
  ],
  ["W1-a", /^platform\/(?:mailroom(?:[./-]|$)|keyed-lock\.ts$)/u],
  ["W1-b", /^platform\/(?:station(?:[./-]|$)|claims\.ts$)/u],
  [
    "W1-c",
    /^platform\/(?:git|command|worktree|tool|host|host-record|process-identity|stored|error|utf8|hash|host-id)\.ts$/u,
  ],
  ["W1-d", /^records\//u],
  ["W1-e", /^(?:seal\/|exclusions\.ts$)/u],
  ["W1-f", /^feature\/(?:dispatch|agents)\//u],
  ["W1-g", /^(?:feature\/(?:settings|ledger|report)\/|(?:tui|gui|rpc)\.ts$)/u],
  [
    "W2-a",
    /^workflow\/review\/(?:(?:actor|window|custody|request|lifecycle|protocol|decision|desk)\.ts$|machine\/)/u,
  ],
  [
    "W2-b",
    /^workflow\/review\/(?:(?:bureau|logic|prefix|tools|command)\.ts$|observer(?:[./-]|$))/u,
  ],
  [
    "W2-c",
    /^workflow\/review\/(?:binding(?:[./-]|$)|(?:interrupted|ship-link)\.ts$)/u,
  ],
  [
    "W2-d",
    /^workflow\/ship\/(?:(?:actor|state|step|handoff|decision|job|protocol)\.ts$|machine\/)/u,
  ],
  [
    "W2-e",
    /^workflow\/ship\/(?:(?:logic|office|evidence|command|storage|desk)\.ts$|effect\/)/u,
  ],
  ["W3-a", /^index\.ts$/u],
]);

// Use the subject of a test, not the owner of the largest helper or fixture it imports.
const TEST: ReadonlyMap<Owner, RegExp> = new Map<Owner, RegExp>([
  [
    "orchestrator",
    /^(?:(?:architecture-fixtures|ci|controls|stored)\/|plugin-|(?:README\.md|actors\.ts|architecture-graph\.ts|changed\.ts|env\.ts|fixtures\.ts|git-fixture\.ts|globals\.ts|harness\.ts|logs\.ts|records-lease-holder\.ts|review-support\.ts|sessions-port\.ts|smoke-bun\.ts|surface\.ts|wall-sleep\.ts|property(?:-dispatch-pair)?\.ts|(?:dispatch|ship)-property-support\.ts)$|(?:architecture|chaos|contracts|ids|machines-matrix|smoke-bun|statecharts-citations|statecharts-conformance|surface|tool-name)\.test\.ts$)/u,
  ],
  ["W1-a", /^(?:keyed-lock|mailroom|xstate-effect(?:-[\w-]+)?)\.test\.ts$/u],
  [
    "W1-b",
    /^(?:claims|home-adoption|owed-events|review-bulletin|station(?:-tap)?|tap-shares)\.test\.ts$/u,
  ],
  ["W1-c", /^(?:git-listing|host-activity|platform-git)\.test\.ts$/u],
  ["W1-d", /^records-[\w-]+\.test\.ts$/u],
  [
    "W1-e",
    /^(?:repo-path|seal-(?:fixes|id|units)|review-(?:capture|render|targets))\.test\.ts$/u,
  ],
  [
    "W1-f",
    /^(?:agents-access|dispatch-[\w-]+(?:\.property)?|hook-bounds)\.test\.ts$/u,
  ],
  [
    "W1-g",
    /^(?:gates(?:-epilogue)?|ledger-[\w-]+|render-settings-fixes|report-render|settings-(?:configure|file|standby|store))\.test\.ts$/u,
  ],
  [
    "W2-a",
    /^review-(?:actor(?:-handover)?|closing|filing|refresh|request|wake-bound)\.test\.ts$/u,
  ],
  [
    "W2-b",
    /^(?:review-(?:actor-port|boot|launches|observe-handover|reads|recheck|rehydrate)|settings-prefix)\.test\.ts$/u,
  ],
  ["W2-c", /^binding(?:-markers)?\.test\.ts$/u],
  [
    "W2-d",
    /^ship(?:-(?:actor|handoff(?:\.property)?|handover|inbox|transitions|yield))?\.test\.ts$/u,
  ],
  ["W2-e", /^ship-(?:bounds|command|evidence|landed)\.test\.ts$/u],
  ["W3-b", /^(?:git-fixture|harness)\.test\.ts$/u],
]);

export const fileOwner = (file: string): Owner => {
  const [tree, ...parts] = file.split("/");
  const rules = tree === "src" ? SOURCE : TEST;
  const local = parts.join("/");

  const matches = [...rules].flatMap(([owner, pattern]) =>
    pattern.test(local) ? [owner] : []
  );

  if (matches.length !== 1 || matches[0] === undefined) {
    throw new Error(
      `${file}: expected one owner, found ${matches.join(", ") || "none"}. Update the ${tree} rules in tools/refactor/ownership-rules.ts.`
    );
  }

  return matches[0];
};

const WHOLE_MACHINES = new Map([
  ["06-review-custody.mmd", "bindingMachine"],
  ["28-plugin-activation.mmd", "stationMachine"],
  ["30-review-actor.mmd", "reviewMachine"],
  ["31-ship-actor.mmd", "shipMachine"],
  ["33-pump.mmd", "pumpMachine"],
  ["34-activation.mmd", "activationMachine"],
  ["35-lease-holding.mmd", "holdingMachine"],
  ["36-review-observer.mmd", "observerMachine"],
]);

export interface Citation {
  readonly file: string;
  readonly anchor: string;
}

export const chartOwner = (chart: string, citations: readonly Citation[]) => {
  const machine = WHOLE_MACHINES.get(chart);

  if (machine !== undefined) {
    const files = new Set(
      citations.flatMap(({ file, anchor }) =>
        new RegExp(`\\b${machine}\\b`, "u").test(anchor) ? [file] : []
      )
    );

    if (files.size !== 1) {
      throw new Error(
        `${chart}: cite ${machine}, the machine this chart draws whole, in exactly one source file.`
      );
    }

    const [file] = files;

    if (file === undefined) {
      throw new Error(`${chart}: missing ${machine} citation.`);
    }

    return fileOwner(file);
  }

  const votes = new Map<Lane, number>();

  for (const { file } of citations) {
    const owner = fileOwner(file);

    if (owner !== "orchestrator") {
      votes.set(owner, (votes.get(owner) ?? 0) + 1);
    }
  }

  // Each distinct citation is a vote; ties go to the later wave, then the earlier seat.
  return (
    [...votes]
      .toSorted(
        ([a, aVotes], [b, bVotes]) =>
          bVotes - aVotes ||
          Number(b[1]) - Number(a[1]) ||
          a.localeCompare(b, "en")
      )
      .at(0)?.[0] ?? "orchestrator"
  );
};
