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
- **No narrating prose comments in source**: prefer clear names and tests over comments explaining _what_ code does. Concise JSDoc (`/** ... */`) and `// Why:`, `// Invariant:`, `// Compat:`, or `// Safety:` comments are permitted for non-obvious ordering, concurrency, and wire-compatibility constraints (`directorate/no-comment`).

Why branding and re-construction matter: nominal brands block plain objects from passing as validated domain instances, and rebuilding through the class instead of spreading into a plain object (`{ ...x, field }`) keeps invariants true after every change. Small classes rebuild with `new X({ ...x, field })` or a method that does it (`Region.shown`, `Gates.remembering`). Aggregates rebuild only through their class's own methods: a `Seal` changes only through its `with<Group>` methods, called from the owning slice's transitions (see [One aggregate, one door](../ARCHITECTURE.md#one-aggregate-one-door)).

### Branching & Membership

- **Tagged unions**: branch exhaustively with `Union.match` (or `Match.tag` + `Match.exhaustive`), test variants on decoded values with `Union.isAnyOf([...])`, and reserve `Union.guards.Tag` for validating `unknown` input (it validates the whole variant). Never read `_tag` at runtime.
- **Names are never compared raw.** A name is a member of a literal schema, a host union's discriminant, or a marker we invented. Never compare one with `===` or `!==`, `switch`/`case`, or `[...].includes(...)` outside its brand/filter definition. Give it a branded owner instead:
  - an **Effect branded type** (`Schema.Literals([...]).pipe(Schema.brand("Name"))` or `Brand.make<Name>(...)`, checked with `.is` / `Schema.is`);
  - a **predicate**: `export const isLocked = Schema.is(PhaseSchema.pick(["locked"]))` (`review/window.ts`);
  - a **getter or method** on the owning class, built on a predicate: `ToolCall.ownerOnly` (`seal/door.ts`), `Seal.pinsCommit`;
  - exhaustive **`Match`** for multi-way branching: `menuAction` in `settings/configure-flow.ts`;
  - a total **`Schema.Record(...).make`** for per-name data: `SCOPE_TITLES` in `settings/configure-flow.ts`. Literal checks inside a `Brand.make` or `Schema.makeFilter` predicate are permitted so the branded owner can define its own validation.
- **Host unions** branch with `Match` on the discriminant (`idleAt`: `Match.when({ state: "idle" }, ...)`) or a named predicate (`isUserInput`: `Schema.is(Schema.Struct({ type: Schema.Literal("user") }))`). Predicates over host records that several slices use live in `platform/host/records.ts`.
- **Where predicates live**: beside the schema that owns the name. Reuse the owner's predicate; never define a second one elsewhere. Build each once at module level, never inside a loop, a function body, or a getter.
- **Plain text is not a name** and may be compared directly: `""`, `"."`, `".."`, path separators, and git's literal output lines (`rel === ".."` in `seal/content.ts`, `line === "GIT binary patch"` in `seal/diff.ts`).
- Never keep bare name constants (`REVIEWER`), `Set<string>`, or `Map<string, ...>` beside the schema that owns those names.
- **Agent ids** never appear inside a string. Interpolate the `Agent`'s id (`` `Only ${Liaison.id} runs a Directorate review` ``). `agents/agent-ids.ts` constructs the IDs from roles; lint gets the spellings from the bundled agent filenames.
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
- **Exempt** (non-data and private helpers): `@opencode/*` host types, host seams with no `make` (`Host`), function types (including `DefineTool` and its tool spec), value-derived types (`ReturnType`, `Effect.Success`, `Layer.Success`), and **unexported intra-module `readonly` helper types** that do not cross a module, wire, tool, or machine boundary.
- **Lint enforces this**: `directorate/no-handwritten-object-type` rejects object type literals and interfaces on **exported declarations** under `src/` except the class brand, a generic slot (a shape that names a type parameter in scope), and a pure function bag. Domain models, stored codecs, tool/RPC inputs, errors, and machine context/events/invoke I/O stay Effect Schemas even when unexported.

## 3. Primitives → Factories → Composition

Build small primitives, instantiate concrete values with factories, and compose them into policies or state machines — instead of scattering name-keyed lookup tables.

### Example A: Primitives, Factories & Time Policy (agents and the budget)

See `review/window.ts` and `agents/agent.ts`: `Window` owns budget timing and phase classification, each `Agent` owns its allowed launches and per-phase order, and `budgetLine` composes these after sampling the clock. The `Agents` record is the single total lookup by id.

```ts
// 1. Primitives: schemas owning their pure behavior (review/window.ts)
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

// (agents/agent.ts)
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

### Example B: Stateful Transitions (dispatches)

Derive values when time is the source of truth (`Window.phaseAt`). Keep I/O outside transitions, and choose the state representation by what the data needs. A live machine (see [Live machines](#live-machines)) decides when a transition runs and who writes its result; the transition itself stays a pure function of the stored record:

- `Dispatch` (`dispatch/run.ts`) carries one field set and stores its `status` directly. There is no second tag to translate.
- Use named transitions that check their guards and rebuild through the owning class. A dispatch that cannot transition leaves the seal unchanged.
- Dispatch's settlement machine (`dispatch/machine/machine.ts`) is rebuilt from the stored run for each step; `dispatch/settlement.ts` applies it in the Review door.

- **Identifiers are branded schemas, converted once at the boundary**: seal, session, message, tool-call, and ledger entry ids are `SealIdSchema`, `SessionIdSchema`, `MessageIdSchema`, `CallIdSchema`, and `EntryIdSchema`, in stored fields and parameters alike, so swapping two ids fails to compile. A string becomes one only where it enters (a tool input through `sealIdOf` or `asEntryId`, hook metadata or a storage key through `asSessionId`); the host's own records already carry the mirrored types.
- **Resolve names once**: decode agent names at the host boundary into an `Actor` (platform's `actor`), resolve them with `agentNamed` or `dispatchableNamed` (both through `agentOf`) or `Actor.role`, and pass `Agent` inward. Reject unknown names wherever authority or permissions are checked; allow a display fallback (e.g., Liaison copy) only at the presentation boundary.

## 4. Deep Modules, Vertical Slices & Ownership

[`../ARCHITECTURE.md`](../ARCHITECTURE.md) is the ownership map: which slices exist, what each owns, which field group of `seal.json` each may change, and how slices may depend on each other. Read it before adding or moving a module. In short:

- **Vertical slices**: each slice is a directory directly under `src/`: `review/`, `agents/`, `dispatch/`, `ledger/`, `report/`, `settings/`, `seal/`, `records/`, and `platform/`. Each slice owns its schema classes, pure logic, `Context.Service` + `Layer`, tool handlers, prompt text, and errors.
- **Source imports**: use package-private `#` paths for imports and re-exports within `src/`, for example `#review/window.ts` or `#exclusions.ts`. `directorate/prefer-source-imports` autofixes relative module specifiers to this form.
- **Two public surfaces**: a slice's _primitive modules_ (schemas, tagged errors, functions over them, copy, defaults; they depend only on other primitives, `effect` and its subpaths, or `@opencode/plugin/rpc`, and define no services or Layers) may be imported by anyone. Its _entry_ (`<slice>/<slice>.ts`: named re-exports of its service, Layer, registrations, and workflows) is imported only by higher bands and the composition roots. Every other module is internal to its slice.
  ```text
  src/review/
  ├── review.ts    # entry: selective named exports; no export * / namespace
  ├── window.ts    # primitive: importable by any slice
  └── machine/    # internal: the Review statechart and its selectors
  ```
- **Deep interfaces**: hide multi-step orchestration behind a small set of cohesive exports, while keeping distinct contracts separate (e.g., ticking tool footer vs. cache-stable prompt notice).
- **Colocate by change, not kind**: never create `types.ts`, `constants.ts`, `utils.ts`, or a shared `model.ts`.
- **One-way dependencies**: imports point down the bands (`review/` → feature slices → `seal/` → `records/` → `platform/`; primitives from anywhere). Feature slices never import each other's entries; Review composes their capabilities. When a lower slice needs a higher one, or a feature needs a sibling, declare the port in the **consumer slice** that needs it (rather than pooling higher-slice ports in `seal/sessions.ts`), as a `Context.Service` provided in a `Layer` (`ActiveSeal`) or a registration parameter that `index.ts` wires. No value-import cycles.
- **Lint enforces the module boundaries**: `directorate/module-boundaries` checks imports and re-exports for cross-slice internals, runtime entry direction, and runtime-free GUI, TUI, and RPC entrypoints. Client entrypoints can import only primitives locally.
- **One aggregate, one door**: send mutations through `ReviewDoor.mutate` to the review's one live actor, which admits, commits, replies, and then adopts. Capture and filing follow the same commit-before-adoption rule. Each `seal.json` field group is rebuilt only through its owner's transitions and `Seal`'s `with<Group>` methods. Another owner's transition may compose it, never rebuild the group itself.
- **Composition root**: `src/index.ts` builds the Layers, runs each slice's registration in order, and wires slices to each other; it holds no tool bodies, hooks, or policy. Package entry points (`index.ts`, `tui.ts`, `gui.ts`, `rpc.ts`) stay at `src/` root.
- **Services as capability seams**: use `Context.Service` only for I/O or state (filesystem, sessions, records) with dependencies captured in the `Layer` (`R = never` on methods). Keep pure logic on schema classes or exported functions.
- **Placement & consolidation**: new concepts belong in their owning slice ([Where new code goes](../ARCHITECTURE.md#where-new-code-goes)). Consolidating or deleting thin modules alongside a capability change or simplification is encouraged; judge file splits by how many modules a reader hops through for one operation, not by putting every invoke or substate in its own file.

### Platform boundaries

- **No Node built-ins in domain code.** Keep `node:*` and bare built-in imports at explicitly allowed host adapters. [`platform/process-identity.ts`](platform/process-identity.ts) defines the `ProcessIdentity` service; its live Layer, `nodeProcessIdentity`, owns the OS process ID (`pid`), hostname (`host`), and liveness probe (`isAlive`). Domain code uses the service.
- **Use Effect platform services in Effect callbacks.** `directorate/no-node-builtins` enforces the import boundary; `directorate/prefer-effect-platform-service` catches raw Node and Bun calls where an Effect service should own the operation.

## Live machines

Seven live `@xstate/effect` machines run the plugin: `stationMachine`, `activationMachine`, `pumpMachine`, `holdingMachine`, `reviewMachine`, `bindingMachine`, and `observerMachine`. Dispatch's `settlement` machine is the only other `createMachine`: it is pure and rebuilt per step. See [One server, many activations](../ARCHITECTURE.md#one-server-many-activations) for the protocol between them and `test/xstate-effect.test.ts` for the runtime contracts these rules rely on.

- **When to use `EffectActor` vs. plain Effect.** Use `@xstate/effect` `EffectActor` whenever a long-lived lifecycle handles **concurrent external events, timers/delays, parallel regions, or cancellable multi-phase states** (and never replace that with implicit boolean flags or manual state loops). For linear single-shot or mutex-serialized workflows with no concurrent event protocol, plain Effect (`Effect.gen`, `Semaphore`/`keyedLock`, `Ref`, `Stream`) is preferred over adding a `KeyedActorFamily` + machine scaffold.
- **Organize around the machine's protocol.** `machine.ts` supplies `setupEffect` and the root; where regions need their own files, use `machine/machine.ts` for the root and `createStateConfig` in each region module. Put events and invoke input/output schemas in the owning protocol and colocate registered implementations with it (`effects.ts` or `effect/`). Keep aggregate transitions and decisions beside the aggregate, not in the actor.
- **Policy returns decisions; machines route.** Match tagged outcomes exhaustively and return targets only from statechart configuration. Use a `choice` for routing that needs only target and input, not an action or context patch. A mode belongs in a state or tag when one region owns it; share transitions on a parent state rather than cloning them.
- **Match data to its lifetime.** Use state input when a value is fixed on entry and belongs to that subtree. If parallel regions share changing data, keep it in root context, using a tagged union for legitimate alternatives (`Review` holds `Capturing | Held | Unheld`). A typestate refines an existing root field; it does not add one. Use non-transforming schemas (e.g. `Schema.toType`) for runtime validation of decoded values.
- **Selectors own reads.** Outside the owning machine module or directory, pass a snapshot whole to one of its helper selectors instead of reading context, state names, or tags at the call site. For single-file machines (`holdingMachine`, `bindingMachine`, `observerMachine`), colocate those helpers in the machine file rather than creating a separate `selectors.ts`.

- **`setupEffect` with registered implementations only.** Every invoked effect is a named actor logic (`createEffectLogic`, `createEffectEventStreamLogic`) in `setupEffect({ actors })`, and every effectful action is a named entry in `actions` with a `params` schema, enqueued as `enq(actions.name, { ...params, self })`. An Effect returned inline is silently discarded; lint (`xstate-effect/no-inline-effect`) rejects it.
- **Context is Schema data.** Declare actor context, events and input with Effect Schemas; give internal events and invokes schemas too. Keep reply `Deferred`s, job bodies, latches, actor resources and other non-data in the Layer, not in context. Invokes yield the capability they need directly; keep the desk for machine-specific state and actions, not general I/O forwarding.
- **One params object per action.** Match it with a `params` schema and resolve services through the actor's Layer, never by closing over module state.
- **The pumpable contract.** Tag `busy` wherever a FIFO command cannot be taken; correlate command admission by `requestId` and a selector. Admission (`sendAndAwait`) is not a domain reply. A completed job answers once on its reply channel if the caller is still waiting. A caller can time out or be interrupted, or hear `WriterStopped`; a late reply may be dropped. Handle `cancel` in every busy state without leaving a committing state. Stop the writer's scope before releasing its claim; a contender does not direct the incumbent to stop.
- **Name retained state and its owner.** Keep long-lived tables in modules named for them, with explicit insert, transfer, cleanup, and Scope ownership. A reply slot, a queued body, a cancellation latch, and a still-running storage write have different lifetimes.
- **Waiting is a dependency.** Use a capability or port to reach another family and follow the [ask DAG](../ARCHITECTURE.md#the-ask-dag). Running a posted completion (`afterHandled`) or joining a detached worker is still a wait. Only mutate inline when the current Review invocation demonstrably holds that exact seal.
- **Invariant W: commit, then adopt.** An effect that writes durable state writes from intent to outcome in one uninterruptible region, answers its caller inside that region, bounds every host call in it, and hands back only what it committed; the transition adopts that and nothing else. Closing the actor's Scope finishes such an effect but delivers no `onDone`. Never persist actor snapshots (`createSnapshotCodec`), and never resend a prompt whose admission is uncertain. See [Invariant W](../ARCHITECTURE.md#invariant-w-commit-then-adopt).
- **Handle every event a busy machine may receive, in every state it may arrive in.** An event a state does not handle is dropped without a trace: it is not a dead letter. `test/machine-checks/machines-matrix.test.ts`, included by `test/machine-checks.test.ts`, enumerates every event × configuration pair of the seven machines and fails on one unhandled, unless a reasoned rule there says it cannot arrive (the Pump offers commands only to an actor that is not `busy`; Review's `restore` is eventless; the Station's `SUBSCRIBED` and `ITEM` come only from its own gated stream). Put events that may come at any time on the root (Review's `cancel`, `LAUNCH`, and `TAKE_ORIGIN`; Binding's `cancel` and `CLEAR_MARKER_IF`), or handle them explicitly in each state they can reach (the activation's `FENCE`, `RESUME`, and `SUSPEND`). Give each command state an answer even when there is nothing to do (Review answers `GET_SETTINGS_LINE` while `capturing` or `closing` with "not served").
- **Timers run on the Effect `Clock`.** Use named `delays` read from context in `after`, and re-arm by re-entering the state (`reenter: true`, or an internal event such as `WINDOW_CHANGED`). Tests drive them with `TestClock`; nothing sleeps for real. Nothing in `src/` calls `Effect.sleep`: a machine's wait is an `after` delay (the lease holding's heartbeat too: `holding --after 15 s--> beating --> holding`), and any other wait is a deadline on one call (`Effect.timeout*`, `beforeHookDeadline`).
- **Nothing fire-and-forget outlives the activation.** Work no caller waits for runs on the activation's own fiber (Mailroom `detach`), and a write a hook or the tap queues but does not own is posted (Mailroom `post`, `ReviewDoor.post`): both live in the activation's root scope, which closes only after every Pump stopped. Never `Effect.forkDetach`: the one in `src/` is the Mailroom's own close, whose drain must outlive the closer's 30-second wait. Retry and repeat by `Effect.retry` and `Effect.repeat` with a schedule (`times`, `while`, `until`), never a loop.
- **A hook answers within its 10-second deadline, and never scans the store.** `asHook` supplies one deadline across admission, all I/O, and all waits. Use `beforeHookDeadline` and name the fallback with `pastHookDeadline`. Budget enforcement fails closed on an unconfirmed Directorate review. Use `SessionRouting.hinted`, which tries the local committed view first; never use `SessionRouting.active` on a hook path because its fallback scans the store. Joining a review can install hints. A tool or the tap may do the authoritative lookup under its own deadline.
- **Long-lived actors come from `createEffectActor`,** in a Scope owned by their lifetime. Review and Binding writers run in the Mailroom's per-key writer scopes under their claims. Never spawn them as machine children: a spawned child is a plain XState actor without `sendAndAwait`, `waitFor`, or a Scope of its own.
- **Zero dead letters.** An event an actor rejected (sent to a stopped actor, refused by its schemas, or an internal event sent from outside) is a protocol bug. The Mailroom counts and logs each one, and every test that registers `afterEach(verifyLogs)`, and every harness test, fails if any activation counted one during it. An unhandled event is not counted, which is why the rule above is a rule.
- **Register new live machines in the event matrix.** Add a matrix fixture, routing witnesses, and applicable protocol properties. Never weaken the matrix or machine inventory checks.
- **Tests isolate every root.** A test that builds an activation gives it its own HOME, XDG directories, and state root (the harness does this): the server lease and plugin storage are shared by every activation that reads the same roots, so a test on the real ones would contend with the developer's own OpenCode server and could write into the real state root or settings.

## Gotchas

- **Stored schemas are compatibility contracts**: `seal.json`, `ledger.json`, `directorate.json`, archives, agent names, and tool names outlive the code that wrote them. Never rename literals, tighten fields, or alter encoded shapes without `Schema.withDecodingDefaultKey` or `Schema.decodeTo` plus a legacy fixture.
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
- **Test at the fastest level that proves the guarantee:** test pure policies and transitions directly (`test/pure-*`), service/actor protocols on in-memory runtimes (`test/inmemory-runtime`, `test/*-services`), and host-facing behavior through the plugin boundary (`test/plugin-*`). Drive timers with `TestClock`; never add real wall-clock sleeps.
- **Run targeted deferred checks when your edit touches them** (omitted from `bun run test` / `bun run check` for speed):
  - Stored schemas or wire codecs → `test:file ./test/wire-compatibility.test.ts` and `test:file ./test/restart-upgrade.test.ts` (in separate invocations; keep historical wire inputs intact and add new fixtures under `test/stored/`).
  - Live machines, machine schemas, or JSON/storage boundaries → `bun test/run.ts --suite policy` from `packages/opencode-directorate`.
  - Host tools, hooks, commands, agents, skills, or RPCs → `test:file ./test/surface.test.ts` (regenerate with `bun test/surface.ts` and review the diff when intentional).
  - Guarded invariants → `bun run controls --changed` (or `--only <id>`).

### Done criteria

A change under `src/` is done when:

1. `bun run check` passes (and `bun run ci` before merge or whenever deferred policy/compatibility surfaces changed).
2. `bun run typecheck` output contains no Effect language-service suggestions (`effect(schemaNumber)`, `effect(schemaClassMissingBrand)`); they fail its exit code (`ignoreEffectSuggestionsInTscExitCode: false`), but read the output too.
3. Any persisted-schema change includes round-trip and legacy-fixture tests.
4. Every command prints no diagnostic at all: no errors, warnings, hints, notices, or informational lines from lint, formatting, type checking (Effect language-service suggestions included, at any severity), the build, or tests. Tests print only the runner's results. Run effects through `test/logs.ts`'s runners and register `afterEach(verifyLogs)`, so an undeclared warning fails the test; a test that triggers a logged failure on purpose declares it with `expectWarnings`. Fix a diagnostic's cause. Never silence it with a disable comment, an ignore entry, or a relaxed config, and never leave it as "informational".
