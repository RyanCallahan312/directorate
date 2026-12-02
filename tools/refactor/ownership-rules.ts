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
  [
    "W1-a",
    /^platform\/(?:mailroom(?:[./-]|$)|(?:activation|pump)\/|(?:activation-id|hook-deadline|keyed-lock|office|reply-channel)\.ts$)/u,
  ],
  [
    "W1-b",
    /^platform\/(?:station(?:[./-]|$)|(?:change-bulletin|claims(?:-table)?|heard|owed-events|retained-entries|session-hints|writer-carryover)\.ts$)/u,
  ],
  [
    "W1-c",
    /^platform\/(?:git|git-command|git-history|git-listing|github|command|worktree|tool|hook|host|host-record|process-identity|stored|error|utf8|hash|host-id)\.ts$/u,
  ],
  ["W1-d", /^records\//u],
  ["W1-e", /^(?:seal\/|exclusions\.ts$)/u],
  ["W1-f", /^feature\/(?:dispatch|agents)\//u],
  ["W1-g", /^(?:feature\/(?:settings|ledger|report)\/|(?:tui|gui|rpc)\.ts$)/u],
  [
    "W2-a",
    /^workflow\/review\/(?:(?:actor|window|custody|request|lifecycle|protocol|decision|desk)\.ts$|lifecycle\/(?:capture|evidence|recheck|refresh)\.ts$|machine\/)/u,
  ],
  [
    "W2-b",
    /^workflow\/review\/(?:(?:active-seal|bureau|cancellation-latches|capture(?:-requests)?|command|door(?:-access|-jobs)?|filing-channels|foreign-recovery|inner-door|launches|logic|observation|prefix|reconciliation|session-ports|settings-line|tools|writer-office)\.ts$|effect\/|observer(?:[./-]|$))/u,
  ],
  [
    "W2-c",
    /^workflow\/review\/(?:binding(?:[./-]|$)|(?:interrupted|ship-link)\.ts$)/u,
  ],
  [
    "W2-d",
    /^workflow\/ship\/(?:(?:actor|state|step|handoff|decision|job|protocol|run|write-number)\.ts$|machine\/)/u,
  ],
  [
    "W2-e",
    /^workflow\/ship\/(?:(?:logic|office|outstanding-writes|evidence|host-evidence|command|storage|desk|invocations|prompt)\.ts$|effect\/|office\/(?:hooks|host-events|recovery|writers)\.ts$)/u,
  ],
  ["W3-a", /^index\.ts$/u],
]);

// Use the subject of a test, not the owner of the largest helper or fixture it imports.
const TEST: ReadonlyMap<Owner, RegExp> = new Map<Owner, RegExp>([
  [
    "orchestrator",
    /^(?:(?:arbitraries|architecture-fixtures|blackbox|ci|compiler-lifecycle-fixtures|machine-protocol|machine-routing|overlap|stored|wire)\/|architecture-semantic(?:-[a-z0-9]+)*(?:\.test)?\.ts$|controls\/(?:RESULTS\.md|(?:catalog|control|harness\.test|reporter|run)\.ts)$|plugin-|(?:README\.md|actors\.ts|architecture-graph\.ts|changed\.ts|env\.ts|fixtures\.ts|git-fixture\.ts|globals\.ts|harness\.ts|logs\.ts|machine-(?:protocol|routing)(?:\.test)?\.ts|process-claims\.ts|records-lease-holder\.ts|review-support\.ts|sessions-port\.ts|smoke-bun\.ts|surface\.ts|wall-sleep\.ts|property(?:-dispatch-pair)?\.ts|(?:dispatch|ship)-property-support\.ts)$|(?:arbitraries(?:\.test)?\.ts)$|(?:architecture|chaos|contracts|ids|machines-matrix|native-compiler-(?:close-failures|lifecycle)|reload-overlap|semantic-policy|smoke-bun|statecharts-citations|statecharts-conformance|surface|tool-name)\.test\.ts$)/u,
  ],
  [
    "W1-a",
    /^(?:keyed-lock|mailroom(?:-pump-disposition|-schedules\.property)?|xstate-effect(?:-[\w-]+)?)\.test\.ts$/u,
  ],
  [
    "W1-b",
    /^(?:claims|home-adoption|owed-events|review-bulletin|station(?:-tap(?:-schedules\.property)?)?|tap-shares)\.test\.ts$/u,
  ],
  [
    "W1-c",
    /^(?:git-listing|host-activity|host-invocation-context|platform-git)\.test\.ts$/u,
  ],
  ["W1-d", /^records-(?:[\w-]+|lease-schedules\.property)\.test\.ts$/u],
  [
    "W1-e",
    /^(?:repo-path|seal-(?:aggregate|capture-paths|diff|fixes|id|units)|review-(?:capture|render|targets))\.test\.ts$/u,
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
    /^(?:review-(?:activation-policy|actor-port|boot|capture-commit|invoke-effects|launches|observe-handover|reads|recheck|reconcile-key|rehydrate)|settings-prefix)\.test\.ts$/u,
  ],
  ["W2-c", /^binding(?:-markers)?\.test\.ts$/u],
  [
    "W2-d",
    /^ship(?:-(?:actor|handoff(?:\.property)?|handover|inbox|live-routing|transitions|yield))?\.test\.ts$/u,
  ],
  ["W2-e", /^ship-(?:bounds|command|evidence|landed)\.test\.ts$/u],
  ["W3-b", /^(?:git-fixture|harness)\.test\.ts$/u],
]);

const MACHINE_SPEC_OWNERS: ReadonlyMap<string, Owner> = new Map([
  ["activation", "W1-a"],
  ["binding", "W2-c"],
  ["fixtures", "orchestrator"],
  ["holding", "W1-d"],
  ["observer", "W2-b"],
  ["pump", "W1-a"],
  ["review", "W2-a"],
  ["rules", "orchestrator"],
  ["ship", "W2-d"],
  ["station", "W1-b"],
]);

const TREE_RULES = new Map([
  ["src", SOURCE],
  ["test", TEST],
]);

const CONTROL_OWNERS: ReadonlyMap<string, Lane> = new Map([
  ["dispatch-agents", "W1-f"],
  ["host", "W1-c"],
  ["mailroom", "W1-a"],
  ["records", "W1-d"],
  ["review-binding", "W2-c"],
  ["review-bureau", "W2-b"],
  ["review-machine", "W2-a"],
  ["seal", "W1-e"],
  ["settings", "W1-g"],
  ["ship-machine", "W2-d"],
  ["ship-office", "W2-e"],
  ["station", "W1-b"],
]);

export const isCompileFixture = (file: string) =>
  /^test\/controls\/fixtures\/.+\.ts\.txt$/u.test(file);

const controlsOwner = (file: string): Owner | undefined => {
  const catalog = /^test\/controls\/catalog\/(?<name>[^/]+)\.ts$/u.exec(file);

  if (catalog) {
    return CONTROL_OWNERS.get(catalog.groups?.name ?? "");
  }

  if (file.startsWith("test/controls/fixtures/")) {
    const lane = /^test\/controls\/fixtures\/(?<name>[^/]+)\//u.exec(file);

    return CONTROL_OWNERS.get(lane?.groups?.name ?? "") ?? "orchestrator";
  }
};

export const fileOwner = (file: string): Owner => {
  // Normalize only the lookup; inventories, imports, and citations keep the Git path.
  const lookup = file.replace(/\.(?:[cm]ts|tsx)$/u, ".ts");
  const [tree = "", ...parts] = lookup.split("/");
  const rules = TREE_RULES.get(tree) ?? [];
  const local = parts.join("/");

  const matches = [...rules].flatMap(([owner, pattern]) =>
    pattern.test(local) ? [owner] : []
  );

  const machineSpec = /^test\/machines\/(?<name>[^/]+)\.ts$/u.exec(lookup);
  const machineOwner = MACHINE_SPEC_OWNERS.get(machineSpec?.groups?.name ?? "");

  for (const owner of [machineOwner, controlsOwner(lookup)]) {
    if (owner !== undefined) {
      matches.push(owner);
    }
  }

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
