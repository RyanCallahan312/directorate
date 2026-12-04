# Directorate `src/`: Modeling & Architecture

Rules for everything under `packages/opencode-directorate/src/`. Read the root `AGENTS.md` and the [`effect-ts` skill](../../../.agents/skills/effect-ts/SKILL.md) for general Effect 4 mechanics; this file sets Directorate's domain modeling and the Effect patterns its slices use. [`../ARCHITECTURE.md`](../ARCHITECTURE.md) is the ownership map.

## 1. Schema First

Every domain concept starts as an Effect Schema: values, identifiers, enums, states, events, errors, and tool inputs.

- **Named domain concepts**: branded `Schema.Class<Self, { readonly brand: unique symbol }>("directorate/Name")(...)`. Pass a `.check(Schema.makeFilter(...))` struct for cross-field invariants.
- **Variants with different fields**: branded `Schema.TaggedClass` members combined with `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))` (or `Schema.TaggedUnion` for plain records). If every state carries the same fields, use one branded class with a `Schema.Literals` status.
- **Expected failures**: branded `Schema.TaggedError<Self, { readonly brand: unique symbol }>()("Tag", fields)`.
- **Closed name sets & total tables**: `Schema.Literals([...])` and `Schema.Record(KeySchema, ValueSchema)` constructed via `.make(...)` so missing keys fail at compile time and module load.
- **Anonymous shapes & tool inputs**: `Schema.Struct({ ... })`.
- **Numbers**: `Schema.Finite` (not `Schema.Number`, which accepts `NaN`/`Infinity`).
- **Time**: instants are `DateTime.Utc`; spans are `Duration`. Keep persisted ISO strings and epoch milliseconds unchanged with `Time` and `EpochMillis` in `platform/stored.ts`. Convert to raw numbers at the boundary that needs them (e.g., XState delay milliseconds), not throughout policy.
- **No prose comments in source**: name the mode, decision, guard, or capability in code; name the invariant in a test, and record cross-machine protocol here or in `ARCHITECTURE.md`.

Why branding and re-construction matter: nominal brands block plain objects from passing as validated domain instances, and rebuilding through the class instead of spreading into a plain object (`{ ...x, field }`) keeps invariants true after every change. Small classes rebuild with `new X({ ...x, field })` or a method that does it (`Region.shown`, `Gates.remembering`). Aggregates rebuild only through their class's own methods: a `Seal` changes only through its `with<Group>` methods, called from the owning slice's transitions (see [One aggregate, one door](../ARCHITECTURE.md#one-aggregate-one-door)).

### Branching & Membership

- **Tagged unions**: branch exhaustively with `Union.match` (or `Match.tag` + `Match.exhaustive`), test variants on decoded values with `Union.isAnyOf([...])`, and reserve `Union.guards.Tag` for validating `unknown` input (it validates the whole variant). Never read `_tag` at runtime.
- **Names are never compared raw.** A name is a member of a literal schema, a host union's discriminant, or a marker we invented. Never compare one with `===` or `!==`, `switch`/`case`, or `[...].includes(...)`. Ask its owner instead:
  - a **predicate**: `export const isLocked = Schema.is(PhaseSchema.pick(["locked"]))` (`workflow/review/window.ts`);
  - a **getter or method** on the owning class, built on a predicate: `ToolCall.ownerOnly` (`seal/door.ts`), `Seal.pinsCommit`;
  - exhaustive **`Match`** for multi-way branching: `menuAction` in `feature/settings/configure-flow.ts`;
  - a total **`Schema.Record(...).make`** for per-name data: `SCOPE_TITLES` in `feature/settings/configure-flow.ts`.
- **Host unions** branch with `Match` on the discriminant (`idleAt`: `Match.when({ state: "idle" }, ...)`) or a named predicate (`isUserInput`: `Schema.is(Schema.Struct({ type: Schema.Literal("user") }))`). Predicates over host records that several slices use live in `platform/host-record.ts`.
- **Where predicates live**: beside the schema that owns the name. Reuse the owner's predicate; never define a second one elsewhere. Build each once at module level, never inside a loop, a function body, or a getter.
- **Plain text is not a name** and may be compared directly: `""`, `"."`, `".."`, path separators, and git's literal output lines (`rel === ".."` in `seal/content.ts`, `line === "GIT binary patch"` in `seal/diff.ts`).
- Never keep bare name constants (`REVIEWER`), `Set<string>`, or `Map<string, ...>` beside the schema that owns those names.
- **Agent ids** never appear inside a string. Interpolate the `Agent`'s id (`` `Only ${Liaison.id} runs a Directorate review` ``). `feature/agents/agent-ids.ts` constructs the IDs from roles; lint gets the spellings from the bundled agent filenames.
- **Lint enforces both**: `directorate/no-name-comparison` and `directorate/no-agent-id-in-string` (in `tools/oxlint/directorate/` at the repository root) fail `bun run check` on a raw name comparison or a spelled-out agent id anywhere under `src/`.

## 2. Derive Data Types

A hand-written data type means a schema is missing.

- **Classes** (`Schema.Class`, `Schema.TaggedClass`, `Schema.TaggedError`) are both the schema and the type — no `Schema` suffix and no separate `type` alias.
- **Non-class schemas** (`Schema.Literals`, `Schema.Union`, `Schema.Struct`) use a `Schema` suffix with a derived alias (`export type Phase = typeof PhaseSchema.Type`), because lint enforces `no-redeclare`. Omit the alias when nothing would use it.
- **Stored field groups and stored codecs** are the exception: they are named for the stored shape and take no `Schema` suffix (`Containment`, `Custody`, `StoredWindow`, `Protocol`).
- Annotate function parameters with the class or derived type (`Agent`, `Window`, `Phase`); let locals, return types, and generators infer. Do not narrow locals with annotations (`const phase: Phase = ...`) or type assertions (`as T`, `!`, `any`). `as const` and `satisfies` are fine, though prefer `PhaseSchema.literals` over separate `as const` arrays.
- **Argument objects** are a named `Schema.Struct` or derived from one: `sealing`'s `input` is `typeof SealRequestSchema.Type`, and `Dialogs.prompt` takes `typeof PromptDialogSchema.Type`. With at most three simple parameters, pass them positionally instead.
- **Generic types** let a schema own every non-generic field and add only the generic slot: `DialogChoice<V>` is `ChoiceLabelSchema`'s type plus `{ readonly value: V }`, and the door's `Revision<A>` is `RevisedSchema`'s or `FiledSchema`'s type plus `{ readonly out: A }`.
- **Ports** are pure function bags (`Dialogs`, `ActiveSeal`) or derived from their constructor: `Backend` is `ReturnType<typeof backend>`, and services are `Context.Service<Records, Effect.Success<typeof make>>()`.
- **Exempt** (non-data): `@opencode/*` host types, host seams with no `make` (`Host`), function types (including `DefineTool` and its tool spec), and value-derived types (`ReturnType`, `Effect.Success`, `Layer.Success`).
- **Lint enforces this**: `directorate/no-handwritten-object-type` rejects every object type literal and interface under `src/` except the class brand, a generic slot (a shape that names a type parameter in scope), and a pure function bag.

## 3. Primitives → Factories → Composition

Build small primitives, instantiate concrete values with factories, and compose them into policies or state machines — instead of scattering name-keyed lookup tables.

### Example A: Primitives, Factories & Time Policy (agents and the budget)

See `workflow/review/window.ts` and `feature/agents/agent.ts`: `Window` owns budget timing and phase classification, each `Agent` owns its allowed launches and per-phase order, and `budgetLine` composes these after sampling the clock. The `Agents` record is the single total lookup by id.

```ts
// 1. Primitives: schemas owning their pure behavior (workflow/review/window.ts)
export const PhaseSchema = Schema.Literals(["normal", "drain", "locked"]);

export type Phase = typeof PhaseSchema.Type;

export class Window extends Schema.Class<
  Window,
  { readonly brand: unique symbol }
>("directorate/Window")(
  Schema.Struct({
    budgetMinutes: Schema.Finite,
    createdAt: Schema.DateTimeUtc, // in memory; StoredWindow stores it with Time
    deadline: Schema.DateTimeUtc,
  }).check(windowCheck) // the deadline never precedes createdAt
) {
  /** When the window drains, in epoch milliseconds: the last 20% (6 minutes if longer, but never more than half). */
  get drainsAt() {
    const end = DateTime.toEpochMillis(this.deadline);
    const total = Math.max(1, end - DateTime.toEpochMillis(this.createdAt));

    return end - Math.max(0.2 * total, Math.min(6 * 60_000, 0.5 * total));
  }

  /** Normal, then drain for the last 20% (6 minutes if longer, but never more than half), then locked at the deadline. */
  phaseAt(now: DateTime.Utc) {
    const at = DateTime.toEpochMillis(now);

    if (at >= DateTime.toEpochMillis(this.deadline)) {
      return "locked";
    }

    return at >= this.drainsAt ? "drain" : "normal";
  }
}

// (feature/agents/agent.ts)
export const AgentIdSchema = Schema.Literals(Object.values(AgentIds));

type AgentId = typeof AgentIdSchema.Type;

export class Agent extends Schema.Class<
  Agent,
  { readonly brand: unique symbol }
>("directorate/Agent")({
  dispatches: Schema.Array(AgentIdSchema),
  id: AgentIdSchema,
  launchableIn: Schema.Array(PhaseSchema),
  orders: Schema.Record(PhaseSchema, Schema.String),
  title: Schema.String,
}) {
  mayLaunch(child: Agent, phase: Phase) {
    return (
      this.dispatches.includes(child.id) && child.launchableIn.includes(phase)
    );
  }

  orderFor(phase: Phase) {
    return this.orders[phase];
  }
}

// 2. Factories: each instance owns its data (including prompt text)
export const Auditor = Agent.make({
  dispatches: [],
  id: AgentIds.auditor,
  launchableIn: ["normal"],
  orders: {
    drain: "DRAIN: file surviving candidates now and hand off",
    locked: "LOCKED: file final candidates or notes and stop",
    normal: "investigate",
  },
  title: "Auditor",
});

// … Liaison, Seat, and Compliance alike.

// The single registry: the only name-keyed table
const Agents = Schema.Record(AgentIdSchema, Agent).make({
  [AgentIds.auditor]: Auditor,
  [AgentIds.compliance]: Compliance,
  [AgentIds.liaison]: Liaison,
  [AgentIds.seat]: Seat,
});

export const agentOf = (id: AgentId) => Agents[id];

// 3. Composition: pure policy below, one effectful operation at the edge
export const budgetLine = Effect.fnUntraced(function* budgetLine(
  agent: Agent,
  window: Window
) {
  const b = yield* budget(window); // the phase and minutes left now

  return phaseLine(
    agent,
    b.phase,
    `${b.minutesLeft} min left of ${window.budgetMinutes} · phase ${b.phase}`
  );
});
```

### Example B: Stateful Transitions (dispatches and the ship loop)

Derive values when time is the source of truth (`Window.phaseAt`). Keep I/O outside transitions, and choose the state representation by what the data needs. A live machine (see [Live machines](#live-machines)) decides when a transition runs and who writes its result; the transition itself stays a pure function of the stored record:

- `Dispatch` (`feature/dispatch/lifecycle.ts`) and `ShipState` (`workflow/ship/state.ts`) each carry one field set and store their `status` directly. There is no second tag to translate.
- Ship's steps have different fields. They stay a tagged union in memory; `StepFromStored` decodes the existing text format.
- Use named transitions that check their guards and rebuild through the owning class. A dispatch that cannot transition leaves the seal unchanged; an inapplicable Ship transition leaves its status and fields unchanged.
- Dispatch's settlement machine (`feature/dispatch/machine/machine.ts`) is rebuilt from the stored run for each step; `feature/dispatch/settlement.ts` applies it in the Review door. The Ship actor composes `state.ts`'s transitions and `handoff.ts`'s pure policy in its own states; neither module imports `xstate`.

- **Identifiers are branded schemas, converted once at the boundary**: seal, session, message, tool-call, ship, and ledger entry ids are `SealIdSchema`, `SessionIdSchema`, `MessageIdSchema`, `CallIdSchema`, `ShipIdSchema`, and `EntryIdSchema`, in stored fields and parameters alike, so swapping two ids fails to compile. A string becomes one only where it enters (a tool input through `sealIdOf`, `asShipId`, or `asEntryId`, hook metadata or a storage key through `asSessionId`); the host's own records already carry the mirrored types.
- **Resolve names once**: decode agent names at the host boundary into an `Actor` (platform's `actor`), resolve them with `agentNamed` or `dispatchableNamed` (both through `agentOf`) or `Actor.role`, and pass `Agent` inward. Reject unknown names wherever authority or permissions are checked; allow a display fallback (e.g., Liaison copy) only at the presentation boundary.

## 4. Deep Modules, Vertical Slices & Ownership

[`../ARCHITECTURE.md`](../ARCHITECTURE.md) is the ownership map: which slices exist, what each owns, which field group of `seal.json` each may change, and how slices may depend on each other. Read it before adding or moving a module. In short:

- **Vertical slices**: each slice is a directory that owns its schema classes, pure logic, `Context.Service` + `Layer`, tool handlers, prompt text, and errors. Features live under `src/feature/`, workflows under `src/workflow/`; `seal/`, `records/`, and `platform/` sit beside them.
- **Two public surfaces**: a slice's _primitive modules_ (schemas, tagged errors, functions over them, copy, defaults; they import only `effect` and other primitive modules, and need no `Layer`) may be imported by anyone. Its _entry_ (`<slice>/<slice>.ts`: named re-exports of its service, Layer, registrations, and workflows) is imported only by higher bands and `index.ts`. Every other module is internal to its slice.
  ```text
  src/workflow/review/
  ├── review.ts    # entry: selective named exports; no export * / namespace
  ├── window.ts    # primitive: importable by any slice
  └── machine/    # internal: the Review statechart and its selectors
  ```
- **Deep interfaces**: hide multi-step orchestration behind a small set of cohesive exports, while keeping distinct contracts separate (e.g., ticking tool footer vs. cache-stable prompt notice).
- **Colocate by change, not kind**: never create `types.ts`, `constants.ts`, `utils.ts`, or a shared `model.ts`.
- **One-way dependencies**: imports point down the bands (workflow/ship → workflow/review → feature → seal → records → platform; primitives from anywhere). Features never import each other's entries; only workflows compose features. When a lower slice needs a higher one, or a feature needs a sibling, it declares a port: a `Context.Service` provided in a `Layer` (`ActiveSeal`), or a registration parameter that `index.ts` wires. No value-import cycles.
- **One aggregate, one door**: send mutations through `ReviewDoor.mutate` to the review's one live actor, which admits, commits, replies, and then adopts. Capture, filing, and refresh have their own Review invokes and the same commit-before-adoption rule. Each `seal.json` field group is rebuilt only through its owner's transitions and `Seal`'s `with<Group>` methods. Another owner's transition may compose it, never rebuild the group itself.
- **Composition root**: `src/index.ts` builds the Layers, runs each slice's registration in order, and wires slices to each other; it holds no tool bodies, hooks, or policy. Package entry points (`index.ts`, `tui.ts`, `gui.ts`, `rpc.ts`) stay at `src/` root.
- **Services as capability seams**: use `Context.Service` only for I/O or state (filesystem, sessions, records) with dependencies captured in the `Layer` (`R = never` on methods). Keep pure logic on schema classes or exported functions.
- **Placement**: new concepts belong in their owning slice ([Where new code goes](../ARCHITECTURE.md#where-new-code-goes)). Move code between modules in its own change; do not mix structural moves with behavior changes.

## Live machines

Eight live `@xstate/effect` machines run the plugin. Dispatch's settlement machine is the only other `createMachine`: it is pure and rebuilt per step. See [One server, many activations](../ARCHITECTURE.md#one-server-many-activations) for the protocol between them and `test/xstate-effect.test.ts` for the runtime contracts these rules rely on.

- **Organize around the machine's protocol.** `machine/machine.ts` supplies `setupEffect` and the root; cohesive region files use `createStateConfig`. Put events and invoke input/output schemas in the owning protocol, and registered invoke implementations under `effect/`. Keep aggregate transitions and decisions beside the aggregate, not in the actor.
- **Policy returns decisions; machines route.** Match tagged outcomes exhaustively and return targets only from statechart configuration. Use a `choice` for routing that needs only target and input, not an action or context patch. A mode belongs in a state or tag when one region owns it; share transitions on a parent state rather than cloning them.
- **Match data to its lifetime.** Use state input when a value is fixed on entry and belongs to that subtree. If parallel regions share changing data, keep it in root context, using a tagged union for legitimate alternatives (`Review` holds `Capturing | Held | Unheld`). A typestate refines an existing root field; it does not add one. Use non-transforming schemas (e.g. `Schema.toType`) for runtime validation of decoded values.
- **Selectors own reads.** Outside the owning `machine/`, pass a snapshot whole to one of its selectors. This includes an Office's admission and handover checks and another machine consuming a Review view. Add or change the selector instead of reading context, state names, or tags at the call site.

- **`setupEffect` with registered implementations only.** Every invoked effect is a named actor logic (`createEffectLogic`, `createEffectEventStreamLogic`) in `setupEffect({ actors })`, and every effectful action is a named entry in `actions` with a `params` schema, enqueued as `enq(actions.name, { ...params, self })`. An Effect returned inline is silently discarded; lint (`xstate-effect/no-inline-effect`) rejects it.
- **Context is Schema data.** Declare actor context, events and input with Effect Schemas; give internal events and invokes schemas too. Keep reply `Deferred`s, job bodies, latches, actor resources and other non-data in the Layer, not in context. Invokes yield the capability they need directly; keep the desk for machine-specific state and actions, not general I/O forwarding.
- **One params object per action.** Match it with a `params` schema and resolve services through the actor's Layer, never by closing over module state.
- **The pumpable contract.** Tag `busy` wherever a FIFO command cannot be taken; correlate command admission by `requestId` and a selector. Admission (`sendAndAwait`) is not a domain reply. A completed job answers once on its reply channel if the caller is still waiting. A caller can time out or be interrupted, or hear `WriterStopped`; a late reply may be dropped. Handle `cancel` in every busy state without leaving a committing state. A family with queued work outside its commands (Binding's marker clears) supplies a yield event: the Pump sends it before stopping the actor and gives it up to 10 seconds to flush.
- **Name retained state and its owner.** Keep long-lived tables in modules named for them, with explicit insert, transfer, cleanup, and Scope ownership. A reply slot, a queued body, a cancellation latch, and a still-running storage write have different lifetimes. Keep reload-shared `globalThis` keys, layouts, value shapes and per-table installation semantics stable: native data, Promises and thunks can cross module copies, Effect values and branded classes cannot.
- **Waiting is a dependency.** Use a capability or port to reach another family and follow the [ask DAG](../ARCHITECTURE.md#the-ask-dag). Running a posted completion (`afterHandled`) or joining a detached worker is still a wait. Only mutate inline when the current Review invocation demonstrably holds that exact seal.
- **Invariant W: commit, then adopt.** An effect that writes durable state writes from intent to outcome in one uninterruptible region, answers its caller inside that region, bounds every host call in it, and hands back only what it committed; the transition adopts that and nothing else. Closing the actor's Scope finishes such an effect but delivers no `onDone`. Never persist actor snapshots (`createSnapshotCodec`), and never resend a prompt or wake whose admission is uncertain. See [Invariant W](../ARCHITECTURE.md#invariant-w-commit-then-adopt).
- **Handle every event a busy machine may receive, in every state it may arrive in.** An event a state does not handle is dropped without a trace: it is not a dead letter. `test/machine-checks/machines-matrix.test.ts`, included by `test/machine-checks.test.ts`, enumerates every event × configuration pair of the eight machines and fails on one unhandled, unless a reasoned rule there says it cannot arrive (the Pump offers commands only to an actor that is not `busy`; Review's `restore` is eventless; the Station's `SUBSCRIBED` and `ITEM` come only from its own gated stream). Put events that may come at any time on the root (the Review's `cancel`, `YIELD`, `RECONCILE`, `LAUNCH`, and `TAKE_ORIGIN`; Ship's `cancel` and `RECONCILE`, and `YIELD` on `live`; Binding's `cancel`, `YIELD`, and `CLEAR_MARKER_IF`; the Pump's `CANCEL`, `CLOSE`, `END`, `ENVELOPE`, and `STEP_DOWN`), handle them in each state (the activation's `FENCE`, `RESUME`, and `SUSPEND`, in every state that is not final), or admit them into context in every state (Ship's job-starting events go into its `inbox`), and give each command state an answer even when there is nothing to do (the Review's `capturing` and `closing` answer `GET_SETTINGS_LINE` with "not served").
- **Timers run on the Effect `Clock`.** Use named `delays` read from context in `after`, and re-arm by re-entering the state (`reenter: true`, or an internal event such as `WINDOW_CHANGED`). Tests drive them with `TestClock`; nothing sleeps for real. Nothing in `src/` calls `Effect.sleep`: a machine's wait is an `after` delay (the lease holding's heartbeat too: `holding --after 15 s--> beating --> holding`), and any other wait is a deadline on one call (`Effect.timeout*`, `beforeHookDeadline`).
- **Nothing fire-and-forget outlives the activation.** Work no caller waits for runs on the activation's own fiber (Mailroom `detach`), and a write a hook or the tap queues but does not own is posted (Mailroom `post`, `ReviewDoor.post`): both live in the activation's root scope, which closes only after every Pump stopped. Never `Effect.forkDetach`: the one in `src/` is the Mailroom's own close, whose drain must outlive the closer's 30-second wait. Retry and repeat by `Effect.retry` and `Effect.repeat` with a schedule (`times`, `while`, `until`), never a loop.
- **A hook answers within its 10-second deadline, and never scans the store.** `asHook` supplies one deadline across admission, all I/O, and all waits. Use `beforeHookDeadline` and name the fallback with `pastHookDeadline`. Budget enforcement fails closed on an unconfirmed Directorate review. Use `SessionRouting.hinted`, which tries the local committed view first; never use `SessionRouting.active` on a hook path because its fallback scans the store. Joining a review and boot adoption both install hints. A tool or the tap may do the authoritative lookup under its own deadline.
- **Long-lived actors come from `createEffectActor`,** each in its own child Scope under its claim (the Mailroom's Office does this for Review, Binding, and Ship). Never spawn them as machine children: a spawned child is a plain XState actor without `sendAndAwait`, `waitFor`, or a Scope of its own.
- **Zero dead letters.** An event an actor rejected (sent to a stopped actor, refused by its schemas, or an internal event sent from outside) is a protocol bug. The Mailroom counts and logs each one, and every test that registers `afterEach(verifyLogs)`, and every harness test, fails if any activation counted one during it. An unhandled event is not counted, which is why the rule above is a rule.
- **Register new live machines in the event matrix.** Add a matrix fixture, routing witnesses, and applicable protocol properties. Never weaken the matrix or machine inventory checks.
- **Tests isolate every root.** A test that builds an activation gives it its own HOME, XDG directories, and state root (the harness does this): the server lease and plugin storage are shared by every activation that reads the same roots, so a test on the real ones would contend with the developer's own OpenCode server and could write into the real state root or settings.

## Gotchas

- **Stored schemas are compatibility contracts**: `seal.json`, `ledger.json`, `directorate.json`, ship state, archives, agent names, and tool names outlive the code that wrote them. Never rename literals, tighten fields, or alter encoded shapes without `Schema.withDecodingDefaultKey` or `Schema.decodeTo` plus a legacy fixture.
- **Fixtures guard the contracts**: a stored-contract or host-surface change needs fixtures under `test/stored/`. `test/contracts.test.ts` checks parsed JSON value equality after round-tripping, and `test/surface.test.ts` compares the registered surface with `test/stored/surface.json`.
- **Tool input vs. domain vs. storage**: share field schemas, not whole codecs. Tool inputs passed to `DefineTool` are decoded by the host (do not re-decode) and must use `Schema.optionalKey` — `Schema.optional` emits `anyOf: [..., null]` in JSON Schema.
- **Decoding functions**: use `Schema.decodeUnknownEffect` for `unknown`, `Schema.decodeUnknownOption` for best-effort hook metadata, and `Schema.decodeEffect` when input already matches `Encoded` (e.g., JSON strings into `Schema.fromJsonString`).
- **`schema.make` vs. `Schema.make`**: call `MyClass.make(...)` / `new MyClass(...)` or `.makeEffect(...)` (which fails with `SchemaIssue.Issue` — map it to a domain error). Module-level `Schema.make` builds a schema from an AST, not a value. `.make` drops unknown keys by default.
- **`mapFields` drops struct checks**: `Struct.mapFields(Struct.pick([...]))` preserves field checks but drops outer `.check(...)` refinements unless reapplied. Spreading a struct's `.fields` drops them too, which is why `Seal` re-applies `windowCheck`.
- **Tests stay in `test/*.test.ts`**: the test script runs `bun test/run.ts` over `test/*.test.ts`, so tests inside `src/<slice>/` will not run. Tests sit outside the bands and may import a slice's internal modules directly. Build fixtures with `.make` / `new`, and use `TestClock` for time.

## Fast iteration and verification

See the root [`AGENTS.md`](../../../AGENTS.md#fast-iteration-and-testing) for the repository command ladder, [`../test/README.md`](../test/README.md) for runner/harness details, and [`../test/PROPERTIES.md`](../test/PROPERTIES.md) for suite ownership and compatibility rules.

### Iterating on `src/`

- **Start narrow:** run `bun run oxfmt <files>`, `bun run oxlint <files>`, and `bun run --cwd packages/opencode-directorate test:file ./test/<path> [-t "<title>"]` while editing, then `bun run --cwd packages/opencode-directorate test:changed` to exercise affected tests. Add `--all` for any checks the selector reports as deferred.
- **Test at the fastest level that proves the guarantee:** test pure policies and transitions directly (`test/pure-*`), service/actor protocols on in-memory runtimes (`test/inmemory-runtime`, `test/*-services`, `test/ship-lifecycle`), and host-facing behavior through the plugin boundary (`test/plugin-*`). Drive timers with `TestClock`; never add real wall-clock sleeps.
- **Run targeted deferred checks when your edit touches them** (omitted from `bun run test` / `bun run check` for speed):
  - Stored schemas, wire codecs, or reload-shared `globalThis` tables → `test:file ./test/wire-compatibility.test.ts` and `test:file ./test/reload-overlap.test.ts` (in separate invocations; keep historical wire inputs intact and add new fixtures under `test/stored/`).
  - Live machines, machine schemas, or JSON/storage boundaries → `bun test/run.ts --suite policy` from `packages/opencode-directorate`.
  - Host tools, hooks, commands, agents, skills, or RPCs → `test:file ./test/surface.test.ts` (regenerate with `bun test/surface.ts` and review the diff when intentional).
  - Guarded invariants → `bun run controls --changed` (or `--only <id>`).

### Done criteria

A change under `src/` is done when:

1. `bun run check` passes (and `bun run ci` before merge or whenever deferred policy/compatibility surfaces changed).
2. `bun run typecheck` output contains no Effect language-service suggestions (`effect(schemaNumber)`, `effect(schemaClassMissingBrand)`); they fail its exit code (`ignoreEffectSuggestionsInTscExitCode: false`), but read the output too.
3. Any persisted-schema change includes round-trip and legacy-fixture tests.
4. Every command prints no diagnostic at all: no errors, warnings, hints, notices, or informational lines from lint, formatting, type checking (Effect language-service suggestions included, at any severity), the build, or tests. Tests print only the runner's results. Run effects through `test/logs.ts`'s runners and register `afterEach(verifyLogs)`, so an undeclared warning fails the test; a test that triggers a logged failure on purpose declares it with `expectWarnings`. Fix a diagnostic's cause. Never silence it with a disable comment, an ignore entry, or a relaxed config, and never leave it as "informational".
