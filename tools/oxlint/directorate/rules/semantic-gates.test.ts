import { RuleTester } from "oxlint/plugins-dev";

import { noAnonymousTableRule } from "./no-anonymous-table.ts";
import { noCommentRule } from "./no-comment.ts";
import { noRawTimeRule } from "./no-raw-time.ts";
import { noTargetOutsideMachineRule } from "./no-target-outside-machine.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

tester.run("directorate/no-comment", noCommentRule, {
  invalid: [
    {
      code: "// One line\nconst key = /* block\n    two */ 1;",
      errors: [
        { line: 1, messageId: "comment" },
        { line: 2, messageId: "comment" },
      ],
    },
    {
      code: "// Why:\n// Invariant:   \n// Compat:\t\n// Safety:",
      errors: [
        { line: 1, messageId: "comment" },
        { line: 2, messageId: "comment" },
        { line: 3, messageId: "comment" },
        { line: 4, messageId: "comment" },
      ],
    },
    {
      code: "// Why: preserve the wire data\n// Compat:\n// no longer a continuation",
      errors: [
        { line: 2, messageId: "comment" },
        { line: 3, messageId: "comment" },
      ],
    },
    {
      code: "// Why: preserve the wire data\n\n// detached\n/** separate JSDoc */\n// also detached",
      errors: [
        { line: 3, messageId: "comment" },
        { line: 5, messageId: "comment" },
      ],
    },
    {
      code: "// Safety: writes finish before closure\nconst key = 1; // inline narration",
      errors: [{ line: 2, messageId: "comment" }],
    },
  ],
  valid: [
    'const url = "https://example.test/*"; const token = /\\/\\//u;',
    "/** JSDoc explaining an invariant */\nconst ok = 1;",
    "// Why: preserve v0.2.2 wire compatibility\n// Invariant: write report.md before seal.json\n// Compat: keep optional legacy ship field\n// Safety: bound host calls inside commit\nconst x = 1;",
    "function open() {\n  // Why: preserve v0.2.2 wire compatibility\n  // by retaining the original encoding\n  // until the next major version.\n}",
  ],
});

tester.run(
  "directorate/no-target-outside-machine",
  noTargetOutsideMachineRule,
  {
    invalid: [
      {
        code: 'import { createMachine } from "xstate"; const followed = (target: "adopting" | "unheld") => ({ target }); createMachine({ initial: "unheld", states: { unheld: { always: () => followed("adopting") }, adopting: {} } });',
        errors: [{ messageId: "target" }],
      },
      {
        code: 'const target = "#observer.ended"; const choose = () => ({ target });',
        errors: [{ messageId: "target" }],
      },
      {
        code: 'import { setup } from "xstate"; const kit = setup({}); const ready = { on: { GO: { ["target"]: "ended" } } }; kit.createMachine({ initial: "ready", states: { ready, ended: {} } });',
        errors: [{ messageId: "target" }],
      },
      {
        code: 'import { createMachine as make } from "xstate"; const resume = { target: "resting" } as const; const next = resume; function choose() { return next; } make({ initial: "resting", states: { resting: { on: { NEXT: choose } } } });',
        errors: [{ messageId: "target" }],
      },
      {
        code: "const follow = <T>(value: T) => ({ target: select(value) } satisfies TransitionConfig<T>);",
        errors: [{ messageId: "target" }],
      },
    ],
    valid: [
      'import { setup } from "xstate"; const chart = setup({}).createMachine({ states: { open: { always: ({ context }) => context.done ? { target: "ended" } : undefined } } });',
      'import { createStateConfig } from "xstate"; const region = createStateConfig({ on: { MOVE: { target: "#observer.open" } } });',
      'import { setup } from "xstate"; const region = setup({}).createStateConfig("live.progress", { always: { target: "busy" } });',
      'import { createStateConfig as state } from "xstate"; const region = state<Events>({ on: { MOVE: { target: ".idle" } } } satisfies Region);',
      'import { createMachine as make } from "xstate"; const draft = { target: "branch" }; const context = () => ({ on: { SELECT: draft }, copy: () => ({ target: "archive" }) }); make({ context, initial: "idle", states: { idle: {} } });',
      'import { createMachine as make } from "./domain.ts"; const draft = { target: "branch" }; make({ on: { SELECT: () => draft } });',
      'const repair = (target: Target) => ({ target: Target.make({ ...target, commit: "head" }) });',
      'const repair = (target: Target) => ({ context, input, target: Target.make({ ...target, commit: "head" }) });',
      'const delivery = { target: "production" }; const describe = (): { target: string } => ({ target: "archive" });',
      "const listing = { exportedAt: Time.make(clock), target: seal.target.kind };",
      "const Previous = Schema.Struct({ target: Schema.optionalKey(Schema.toEncoded(Target)) });",
    ],
  }
);

tester.run("directorate/no-raw-time", noRawTimeRule, {
  invalid: [
    {
      code: "export const WATCH_MS = 30_000; const use = <T>(value: T, now: number, wokeAt?: number | undefined) => value;",
      errors: [
        { messageId: "constant" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
      ],
    },
    {
      code: 'import { Schema as S } from "effect"; import { Finite as Raw, optional } from "effect/Schema"; const epoch = S.Finite; const ShipState = S.TaggedClass<ShipState>()("ShipState", { acquiredAt: epoch, ["deliveredAt"]: S.optionalKey(S.Finite), wokeAt: optional(Raw) });',
      errors: [
        { messageId: "rawTime" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
      ],
    },
    {
      code: "type Replay = (until: number, deadline: number | null) => Result;",
      errors: [{ messageId: "rawTime" }, { messageId: "rawTime" }],
    },
    {
      code: 'import * as Kit from "effect"; import * as Shapes from "effect/Schema"; const Types = Kit.Schema; const optional = Shapes.optional; const row = Types.Struct({ now: optional(Types.Finite), beganAt: Shapes.Finite });',
      errors: [{ messageId: "rawTime" }, { messageId: "rawTime" }],
    },
    {
      code: 'import { Finite } from "effect/Schema"; const wire = { deadline: Finite };',
      errors: [{ messageId: "rawTime" }],
    },
    {
      code: 'import { Schema as S } from "effect"; const wire = S.Struct({ now: S.Finite.check(S.isGreaterThan(0)), beganAt: S.Finite.annotate({ title: "Time" }).pipe(S.optional), deliveredAt: S.optional(S.Finite.annotate({ title: "Time" })) });',
      errors: [
        { messageId: "rawTime" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
      ],
    },
    {
      code: "const watch = ({ now, startedAt: start, entry: { timeoutMs } }: { now: number; startedAt: number; entry: { timeoutMs?: number }; }) => start;",
      errors: [
        { messageId: "rawTime" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
      ],
    },
    {
      code: "type Millis = number; type MaybeMillis = (Millis | undefined); const fallback = -20; const watch = <T>(value: T, until: MaybeMillis, now = fallback, delayMs = 1_000) => value;",
      errors: [
        { messageId: "rawTime" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
      ],
    },
    {
      code: 'type Millis = number; interface Entry { readonly seenAt: number; waitMillis?: Millis; readyTimeout: number | null; } type Options = { ["intervalSeconds"]: number; };',
      errors: [
        { messageId: "rawTime" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
      ],
    },
    {
      code: "class Entry { #ageMs: number = 0; readonly ['lastAt']: number = 0; declare timeout: number; }",
      errors: [
        { messageId: "rawTime" },
        { messageId: "rawTime" },
        { messageId: "rawTime" },
      ],
    },
  ],
  valid: [
    'import { Schema as S } from "effect"; const WireTime = EpochMillis; const Owed = S.Struct({ at: S.Finite, deadline: WireTime, deliveredAt: S.optionalKey(WireTime), createdAt: Time, path: S.String });',
    "interface StoredOwedEntry { readonly at: number; readonly seenAt: number } const read = (at: number, until: DateTime.Utc, budgetMs: Duration.Duration) => at;",
    "type StoredRecord = { readonly deliveredAt: number }; type WireRecord = typeof Codec.Encoded; interface Entry { readonly seenAt: DateTime.Utc; timeout?: Duration.Duration; count: number; }",
    "class DelayAdapter { readonly delayMs = Duration.toMillis(deadline); readonly [dynamicTimeout]: number = 0; }",
    'import { Schema } from "effect"; const WATCH = Duration.seconds(30); const input = Schema.Struct({ count: Schema.Finite, exportedAt: Schema.String });',
    'import { Schema } from "effect"; const Millis = Schema.Finite.pipe(Schema.brand("Millis")); const row = Schema.Struct({ deadline: Schema.optional(Millis) }); type Epoch = number & { readonly Epoch: unique symbol }; const read = (now: Epoch, until = 0 as Epoch, at = 0) => at;',
    'import { Schema as S } from "effect"; const Schema = { Finite: DateTime.Utc }; const row = { now: Schema.Finite }; const another = (S: OtherSchema) => ({ now: S.Finite }); const optional = makeEpochCodec; const wire = { deliveredAt: optional(S.Finite) };',
    'import { Finite } from "./shapes.ts"; const row = { now: Finite };',
    'import { Schema as S } from "effect"; const row = S.Struct({ count: S.Finite.annotate({ title: "Count" }), startedAt: EpochMillis.annotate({ title: "Time" }), wokeAt: S.Finite.pipe(S.brand("Millis"), S.optional) }); const report = ({ startedAt, count }: { startedAt: DateTime.Utc; count: number }) => count;',
  ],
});

const mapError = { messageId: "table" };

const processTable = `
  const HEARD = Symbol.for("@rc312/directorate/heard@1");
  const fresh = () => ({ ids: new Set<string>(), layout: 1 });
  const heard = () => {
    const made = fresh();
    Object.defineProperty(globalThis, HEARD, { value: made });
    return made;
  };
`;

tester.run("directorate/no-anonymous-table", noAnonymousTableRule, {
  invalid: [
    {
      code: "class Desk { constructor() { this.items = new Map(); } } const pending = new globalThis.Map();",
      errors: [mapError, mapError],
    },
    {
      code: "export const makeJobs = () => new Map<RequestId, Job>();",
      errors: [mapError],
    },
    {
      code: "function makeJobs() { const jobs = new Map<RequestId, Job>(); return jobs; } export { makeJobs };",
      errors: [mapError],
    },
    {
      code: "export function makeJobs(seed: readonly Job[]) { return new Map(seed.map((job) => [job.id, job])); } const jobs = makeJobs(seed);",
      errors: [mapError],
    },
    {
      code: "const jobs = new Map<JobId, Body>();",
      errors: [mapError],
      filename: "src/desk.ts",
    },
    {
      code: "const desk = <Id, Job>() => { const jobs = new Map<Id, Job>(); const take = (id: Id) => jobs.get(id); return { take }; };",
      errors: [mapError],
      filename: "src/desk.ts",
    },
    {
      code: "function make(flag: boolean) { const jobs = new Map<string, Job>(); if (flag) return idle; return ready ? { take: () => jobs.size } : idle; }",
      errors: [mapError],
      filename: "src/desk.ts",
    },
    {
      code: processTable,
      errors: [mapError],
      filename: "src/station.ts",
    },
    {
      code: processTable,
      errors: [mapError],
      filename: "src/heard.ts",
    },
    {
      code: "const heard = new Set<string>(); globalThis.heard = heard;",
      errors: [mapError],
      filename: "src/heard.ts",
    },
    {
      code: "const jobs = new Map(); const cancels = new Set();",
      errors: [mapError],
      filename: "src/jobs.ts",
    },
    {
      code: "const claimsTable = { holders: new Map(), fenced: new Set() }; const extra = { claims: new Map() };",
      errors: [mapError],
      filename: "src/claims-table.ts",
    },
    {
      code: "export const makeJobs = () => { const jobs = new Map(); return jobs; };",
      errors: [mapError],
      filename: "src/jobs.ts",
    },
    {
      code: "const factory = () => { const table = new Map(); return () => table.size; };",
      errors: [mapError],
      filename: "src/table.ts",
    },
    {
      code: "const activation = Effect.gen(function* () { const waiting = new Map(); const size = Effect.sync(() => waiting.size); return { size }; });",
      errors: [mapError],
      filename: "src/mailroom.ts",
    },
  ],
  valid: [
    "const copy = (map: ReadonlyMap<string, Job>) => new Map(map); export const sealHints = (table: ClaimTables) => new Map(table.seals);",
    "export const snapshot = (entries: readonly Job[]) => { const result = new Map(); for (const entry of entries) result.set(entry.id, entry); return result; };",
    "const fake = (globalThis: MockGlobal) => new globalThis.Map();",
    {
      code: "const outstandingWrites = new Map();",
      filename: "src/outstanding-writes.ts",
    },
    {
      code: "const claimsTable = { holders: new Map(), fenced: new Set() };",
      filename: "src/claims-table.ts",
    },
    {
      code: "const fresh = () => ({ holders: new Map(), fenced: new Set() }); const claims = fresh(); export const claimsTable = () => claims;",
      filename: "src/claims-table.ts",
    },
    {
      code: "const changeBulletinSubscribers = new Map(); export const subscribers = () => changeBulletinSubscribers;",
      filename: "src/change-bulletin.ts",
    },
    "const group = <Id>(entries: readonly Entry<Id>[]) => { const root = new Map<Id, Entry<Id>>(); const fill = (e: Entry<Id>) => root.set(e.id, e); entries.forEach(fill); return { duplicates: Map.groupBy(entries, (entry) => root.get(entry.id)), root }; };",
    "const groups = (files: string[], selected: boolean) => { const known = new Set(files); if (selected && known.has('left')) return [...known]; return files.filter((path) => known.has(path)); };",
    "const movedUnder = (files: string[]) => { const changed = new Set(files); return (path: string) => changed.has(path); }; const moved = movedUnder(files); const affected = moving.filter((path) => moved(path));",
    "const report = Effect.gen(function* () { const seen = new Set<string>(); if (seen.has(path)) return 0; return yield* Effect.succeed(path).pipe(Effect.map((p) => seen.has(p) ? 1 : 0)); });",
    "const Map = createProjection; const graph = new Map();",
  ],
});
