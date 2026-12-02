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
- **Agent ids** never appear inside a string. Interpolate the `Agent`'s id (`` `Only ${Liaison.id} runs a Directorate review` ``), so the ids are written only in `feature/agents/agent.ts`.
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

Abridged from `workflow/review/window.ts` and `feature/agents/agent.ts`:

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
export const AgentIdSchema = Schema.Literals([
  "directorate_liaison",
  "directorate_auditor",
  "directorate_seat",
  "directorate_compliance",
]);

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
  id: "directorate_auditor",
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
  directorate_auditor: Auditor,
  directorate_compliance: Compliance,
  directorate_liaison: Liaison,
  directorate_seat: Seat,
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
- Dispatch's settlement machine (`feature/dispatch/settlement.ts`) is rebuilt from the stored run for each step and applied once, inside the Review actor's door; it is never kept alive. The Ship actor composes `state.ts`'s transitions and `handoff.ts`'s pure policy in its own states; neither module imports `xstate`.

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
  └── actor.ts     # internal: the Review machine
  ```
- **Deep interfaces**: hide multi-step orchestration behind a small set of cohesive exports, while keeping distinct contracts separate (e.g., ticking tool footer vs. cache-stable prompt notice).
- **Colocate by change, not kind**: never create `types.ts`, `constants.ts`, `utils.ts`, or a shared `model.ts`.
- **One-way dependencies**: imports point down the bands (workflow/ship → workflow/review → feature → seal → records → platform; primitives from anywhere). Features never import each other's entries; only workflows compose features. When a lower slice needs a higher one, or a feature needs a sibling, it declares a port: a `Context.Service` provided in a `Layer` (`ActiveSeal`), or a registration parameter that `index.ts` wires. No value-import cycles.
- **One aggregate, one door**: every write to a review goes through `ReviewDoor.mutate`, a command to the review's one live Review actor, which admits it, runs the transition, commits through `Records.commit`, answers, and only then adopts the result. A new review is captured and committed inside its own actor too (`ReviewCapture.capture`, which starts the actor in `capturing`), not through the door. Each `seal.json` field group is rebuilt only through its owner's transitions and `Seal`'s `with<Group>` methods. Another owner's transition may compose it, never rebuild the group itself.
- **Composition root**: `src/index.ts` builds the Layers, runs each slice's registration in order, and wires slices to each other; it holds no tool bodies, hooks, or policy. Package entry points (`index.ts`, `tui.ts`, `gui.ts`, `rpc.ts`) stay at `src/` root.
- **Services as capability seams**: use `Context.Service` only for I/O or state (filesystem, sessions, records) with dependencies captured in the `Layer` (`R = never` on methods). Keep pure logic on schema classes or exported functions.
- **Placement**: new concepts belong in their owning slice ([Where new code goes](../ARCHITECTURE.md#where-new-code-goes)). Move code between modules in its own change; do not mix structural moves with behavior changes.

## Live machines

Eight live `@xstate/effect` machines run the plugin, each hosted by `createEffectActor`: four actors, `Station` (`platform/station.ts`), `Binding` (`workflow/review/binding.ts`), `Review` (`workflow/review/actor.ts`), and `Ship` (`workflow/ship/actor.ts`); the two small machines with which the Mailroom (`platform/mailroom.ts`) fronts the last three, a Pump per aggregate key (`pumpMachine`) and the activation (`activationMachine`); the process's holding of one root's server lease (`holdingMachine`, `records/lease.ts`); and one observer per `Sessions.observe` stream (`observerMachine`, `workflow/review/bureau.ts`). Dispatch's settlement machine is the only other `createMachine`, pure and never kept alive. [One server, many activations](../ARCHITECTURE.md#one-server-many-activations) is the protocol between them; these are the rules for writing any of them. `test/xstate-effect-*.test.ts` pins the runtime behavior each rule rests on.

- **`setupEffect` with registered implementations only.** Every invoked effect is a named actor logic (`createEffectLogic`, `createEffectEventStreamLogic`) in `setupEffect({ actors })`, and every effectful action is a named entry in `actions` with a `params` schema, enqueued as `enq(actions.name, { ...params, self })`. An Effect returned inline is silently discarded; lint (`xstate-effect/no-inline-effect`) rejects it.
- **Context is Schema data.** Declare `schemas.context`, `events`, `input`, and `internalEvents` with Effect Schemas, and keep only decoded values in context: seals, ship states, ids, flags, counters. What is not data (reply `Deferred`s, door jobs, cancellation latches, caller services, a Pump's queued envelopes and its aggregate actor) lives on the machine's desk, a `Context.Service` the actor's Layer provides (`StationDesk`, `BindingDesk`, `ReviewDesk`, `ShipDesk`, `PumpDesk`, `ActivationDesk`, `LeaseDesk`, `ObserverDesk`). State that every module copy of the process must share (the claims, the lease holding's users and its let-go mark, which `retain` must read synchronously in whichever copy calls it) lives on `globalThis` as strings, numbers, native Promises, and thunks only, never another copy's classes or Effect values.
- **One params object per action.** An action takes one object matching its `params` schema; it reaches the desk with `Desk.use`, never by closing over module state.
- **The pumpable contract.** A machine the Mailroom fronts tags `busy` every state that cannot take a command now; gives each command event a `requestId` and records it on admission (`accepted: event.requestId`), so the Pump knows its command was taken and not ignored; answers each admitted command exactly once, from the effect that did the work, on the family's reply Channel (`sendAndAwait` acknowledges only the transition); and handles `cancel` in every busy state by tripping a latch, never by leaving a committing state. A family that queues work outside its commands (Binding's marker clears) passes `yielding`: the Pump sends it before stopping the actor (a handover, an eviction, a drain, a stand-down), and the actor gets 10 seconds to finish what it queued and end.
- **Invariant W: commit, then adopt.** An effect that writes durable state writes from intent to outcome in one uninterruptible region, answers its caller inside that region, bounds every host call in it, and hands back only what it committed; the transition adopts that and nothing else. Closing the actor's Scope finishes such an effect but delivers no `onDone`. Never persist actor snapshots (`createSnapshotCodec`), and never resend a prompt or wake whose admission is uncertain. See [Invariant W](../ARCHITECTURE.md#invariant-w-commit-then-adopt).
- **Handle every event a busy machine may receive, in every state it may arrive in.** An event a state does not handle is dropped without a trace: it is not a dead letter. `test/machines-matrix.test.ts` enumerates every event × configuration pair of the eight machines and fails on one unhandled, unless a reasoned rule there says it cannot arrive (the Pump offers commands only to an actor that is not `busy`; Review's `restore` is eventless; the Station's `SUBSCRIBED` and `ITEM` come only from its own gated stream). Put events that may come at any time on the root (the Review's `cancel`, `YIELD`, `RECONCILE`, `LAUNCH`, and `TAKE_ORIGIN`; Ship's `cancel` and `RECONCILE`, and `YIELD` on `live`; Binding's `cancel`, `YIELD`, and `CLEAR_MARKER_IF`; the Pump's `CANCEL`, `CLOSE`, `END`, `ENVELOPE`, and `STEP_DOWN`), handle them in each state (the activation's `FENCE`, `RESUME`, and `SUSPEND`, in every state that is not final), or admit them into context in every state (Ship's job-starting events go into its `inbox`), and give each command state an answer even when there is nothing to do (the Review's `capturing` and `closing` answer `GET_SETTINGS_LINE` with "not served").
- **Timers run on the Effect `Clock`.** Use named `delays` read from context in `after`, and re-arm by re-entering the state (`reenter: true`, or an internal event such as `WINDOW_CHANGED`). Tests drive them with `TestClock`; nothing sleeps for real. Nothing in `src/` calls `Effect.sleep`: a machine's wait is an `after` delay (the lease holding's heartbeat too: `holding --after 15 s--> beating --> holding`), and any other wait is a deadline on one call (`Effect.timeout*`, `beforeHookDeadline`).
- **Nothing fire-and-forget outlives the activation.** Work no caller waits for runs on the activation's own fiber (Mailroom `detach`), and a write a hook or the tap queues but does not own is posted (Mailroom `post`, `Sessions.post`): both live in the activation's root scope, which closes only after every Pump stopped. Never `Effect.forkDetach`: the one in `src/` is the Mailroom's own close, whose drain must outlive the closer's 30-second wait. Retry and repeat by `Effect.retry` and `Effect.repeat` with a schedule (`times`, `while`, `until`), never a loop.
- **A hook answers within its 10-second deadline, and never scans the store.** A hook body runs under one deadline (`asHook`, which the adapter's `hook` applies): whether the activation serves, every host, plugin-storage, or local-disk read, and every wait on a review or ship draw on it through `beforeHookDeadline`, and the hook names its outcome for a wait cut short with `pastHookDeadline` (refuse, defer to the host's rules, leave the work to a reconciliation or the next call). Budget enforcement fails closed: a Directorate dispatch whose review cannot be confirmed in time is refused (retryably), and a Directorate agent's request is built as at lockdown; only a session outside The Directorate falls back to the host's rules. Answer from the cheapest authoritative source first: `Sessions.hinted` asks the hinted review's live actor here (`peek`) before any host or disk read (`test/hook-bounds.test.ts`). Look a session's review up with `Sessions.hinted` on a hook path, never `Sessions.active`, whose fallback scans the store: a hint a hook needs is set where the session joins the review and rebuilt by boot adoption. A tool or the tap may take the authoritative lookup under its own deadline.
- **Long-lived actors come from `createEffectActor`,** each in its own child Scope under its claim (the Mailroom's Office does this for Review, Binding, and Ship). Never spawn them as machine children: a spawned child is a plain XState actor without `sendAndAwait`, `waitFor`, or a Scope of its own.
- **Zero dead letters.** An event an actor rejected (sent to a stopped actor, refused by its schemas, or an internal event sent from outside) is a protocol bug. The Mailroom counts and logs each one, and every test that registers `afterEach(verifyLogs)`, and every harness test, fails if any activation counted one during it. An unhandled event is not counted, which is why the rule above is a rule.
- **Redraw the chart with the machine.** Atlas charts 06, 28, 30, 31, 33, 34, 35, and 36 ([`statecharts/`](statecharts/README.md)) each draw one live machine whole; `test/statecharts-conformance.test.ts` fails unless each names exactly its machine's states, and fails on a machine in `src/` it does not list. Add, rename, or remove a state and its chart in the same change, and draw a state the chart would group; a new machine gets a whole chart and a fixture for the matrix and conformance tests. Never weaken either test. Each `%% Source:` or `%% Tests:` citation is a code anchor that must match one line in the corresponding tree. Moving it needs no chart edit; renaming it requires updating the citation in the same change.
- **Tests isolate every root.** A test that builds an activation gives it its own HOME, XDG directories, and state root (the harness does this): the server lease and plugin storage are shared by every activation that reads the same roots, so a test on the real ones would contend with the developer's own OpenCode server and could write into the real state root or settings.

## Gotchas

- **Stored schemas are compatibility contracts**: `seal.json`, `ledger.json`, `directorate.json`, ship state, archives, agent names, and tool names outlive the code that wrote them. Never rename literals, tighten fields, or alter encoded shapes without `Schema.withDecodingDefaultKey` or `Schema.decodeTo` plus a legacy fixture.
- **Fixtures guard the contracts**: a stored-contract or host-surface change needs fixtures under `test/stored/`. `test/contracts.test.ts` round-trips them byte for byte, `test/surface.test.ts` compares the registered surface with `test/stored/surface.json`, and `test/architecture.test.ts` checks imports and the Layout block in `ARCHITECTURE.md`.
- **Tool input vs. domain vs. storage**: share field schemas, not whole codecs. Tool inputs passed to `DefineTool` are decoded by the host (do not re-decode) and must use `Schema.optionalKey` — `Schema.optional` emits `anyOf: [..., null]` in JSON Schema.
- **Decoding functions**: use `Schema.decodeUnknownEffect` for `unknown`, `Schema.decodeUnknownOption` for best-effort hook metadata, and `Schema.decodeEffect` when input already matches `Encoded` (e.g., JSON strings into `Schema.fromJsonString`).
- **`schema.make` vs. `Schema.make`**: call `MyClass.make(...)` / `new MyClass(...)` or `.makeEffect(...)` (which fails with `SchemaIssue.Issue` — map it to a domain error). Module-level `Schema.make` builds a schema from an AST, not a value. `.make` drops unknown keys by default.
- **`mapFields` drops struct checks**: `Struct.mapFields(Struct.pick([...]))` preserves field checks but drops outer `.check(...)` refinements unless reapplied. Spreading a struct's `.fields` drops them too, which is why `Seal` re-applies `windowCheck`.
- **Tests stay in `test/*.test.ts`**: the test script runs `node --test test/*.test.ts`, so tests inside `src/<slice>/` will not run. Tests sit outside the bands and may import a slice's internal modules directly. Build fixtures with `.make` / `new`, and use `TestClock` for time.

## Verification

A change under `src/` is done when:

1. `bun run check` passes.
2. `tsc --noEmit` output contains no Effect language-service suggestions (`effect(schemaNumber)`, `effect(schemaClassMissingBrand)`); they fail its exit code (`ignoreEffectSuggestionsInTscExitCode: false`), but read the output too.
3. Any persisted-schema change includes round-trip and legacy-fixture tests.
4. Every command prints no diagnostic at all: no errors, warnings, hints, notices, or informational lines from lint, formatting, type checking (Effect language-service suggestions included, at any severity), the build, or tests. Tests print only the runner's results. Run effects through `test/logs.ts`'s runners and register `afterEach(verifyLogs)`, so an undeclared warning fails the test; a test that triggers a logged failure on purpose declares it with `expectWarnings`. Fix a diagnostic's cause. Never silence it with a disable comment, an ignore entry, or a relaxed config, and never leave it as "informational".
