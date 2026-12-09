import type { Plugin } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { Tool } from "@opencode/schema/tool";
import {
  Context,
  Duration,
  Effect,
  HashMap,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
} from "effect";

import { Actor, Agent, agentNamed } from "#agents/agent.ts";
import { warnUnlessInterrupted } from "#platform/error.ts";
import { asHook } from "#platform/host/hook-deadline.ts";
import {
  ActivationAdmission,
  adaptHostCall,
  Host,
} from "#platform/host/services.ts";

type Body<Args extends unknown[], A, R> = (
  ...args: Args
) => Effect.fn.Return<A, Error, R>;

const ToolReplySchema = Schema.Struct({ content: Schema.String });

export const isSubagentTool = Schema.is(Schema.Literal("subagent"));

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];

const ToolMetadataSchema = Schema.Struct({
  description: Schema.String,
  harness: Schema.optionalKey(Schema.Boolean),
  lockdown: Schema.optionalKey(Schema.Array(Agent)),
  name: Schema.String,
});

type ToolSpec<
  R,
  Input extends Schema.Codec<unknown, unknown>,
> = typeof ToolMetadataSchema.Type & {
  readonly input: Input;
  readonly execute: Body<
    [input: Input["Type"], c: Tool.Context, name: string],
    typeof ToolReplySchema.Type,
    R
  >;
  readonly files?: (input: Input["Type"]) => readonly (string | undefined)[];
};

export type DefineTool<R> = <Input extends Schema.Codec<unknown, unknown>>(
  spec: ToolSpec<R, Input>
) => void;

class ToolDeclaration extends Schema.Class<
  ToolDeclaration,
  { readonly brand: unique symbol }
>("directorate/ToolDeclaration")({
  harness: Schema.Boolean,
  lockdown: Schema.Array(Agent),
  name: Schema.String,
}) {}

const makeActivationCatalog = Effect.gen(function* makeActivationCatalog() {
  const declarationsByName = yield* Ref.make(
    HashMap.empty<string, ToolDeclaration>()
  );

  const declaration = (tool: string) =>
    Ref.get(declarationsByName).pipe(
      Effect.map((m) => Option.getOrUndefined(HashMap.get(m, tool)))
    );

  return {
    declare: (replacementByName: HashMap.HashMap<string, ToolDeclaration>) =>
      Ref.update(declarationsByName, (m) =>
        HashMap.union(m, replacementByName)
      ),
    harness: (tool: string) =>
      declaration(tool).pipe(
        Effect.map(
          (d) => tool.startsWith("directorate_") && (d?.harness ?? true)
        )
      ),
    keeps: (agent: string | undefined, tool: string) =>
      declaration(tool).pipe(
        Effect.map((d) => {
          const by = agentNamed(agent);

          return by !== undefined && (d?.lockdown.includes(by) ?? false);
        })
      ),
  };
});

export class ToolCatalog extends Context.Service<
  ToolCatalog,
  Effect.Success<typeof makeActivationCatalog>
>()("directorate/ToolCatalog") {
  static readonly layer = Layer.effect(ToolCatalog, makeActivationCatalog);
}

/** A host whose experimental surface offers stateless text generation; older hosts and test doubles omit it. */
const offersTextGeneration = Schema.is(
  Schema.Struct({
    generate: Schema.Struct({ text: Schema.declare(Predicate.isFunction) }),
  })
);

/** The longest one stateless generation may take before its caller falls back. */
export const GENERATION_TIMEOUT = Duration.seconds(20);

const makeHostGeneration = Effect.gen(function* makeHostGeneration() {
  const host = yield* Host;
  const supported = offersTextGeneration(host.experimental);

  return {
    supported,
    /**
     * One stateless generation (no session, history, or tools), bounded by {@link GENERATION_TIMEOUT}. None when the
     * host offers no generation, fails, or runs out of time: callers fall back to what they can build without it.
     */
    text: (prompt: string) =>
      supported
        ? adaptHostCall("generating text")(
            host.experimental.generate.text.bind(host.experimental.generate),
            { prompt }
          ).pipe(
            Effect.map(({ text }) => Option.some(text)),
            Effect.timeoutOption(GENERATION_TIMEOUT),
            Effect.map(Option.flatten),
            Effect.orElseSucceed(() => Option.none<string>())
          )
        : Effect.succeedNone,
  };
});

/** Stateless text generation through the host, as a capability port: no session's context window sees it. */
export class HostGeneration extends Context.Service<
  HostGeneration,
  Effect.Success<typeof makeHostGeneration>
>()("directorate/HostGeneration") {
  static readonly layer = Layer.effect(HostGeneration, makeHostGeneration);
}

const wrapHostHook =
  <R>(services: Context.Context<R>, serving: () => Effect.Effect<boolean>) =>
  <A>(name: string, body: (event: A) => Effect.fn.Return<void, Error, R>) => {
    const run = Effect.fn(`Directorate.${name}`)(body);

    return (event: A) =>
      asHook(
        serving().pipe(
          Effect.flatMap((enabled) =>
            enabled
              ? run(event).pipe(Effect.provideContext(services))
              : Effect.void
          )
        )
      ).pipe(warnUnlessInterrupted(name));
  };

/** A hook's refusal of the call it guards: the host rejects that call with this message. */
export class HookRefused extends Schema.TaggedError<
  HookRefused,
  { readonly brand: unique symbol }
>()("HookRefused", { message: Schema.String }) {}

const isHookRefused = (error: Error): error is HookRefused =>
  error instanceof HookRefused;

/** Like a hook, but a {@link HookRefused} from the body rejects the guarded call instead of warning. */
const wrapRefusableHook =
  <R>(services: Context.Context<R>, serving: () => Effect.Effect<boolean>) =>
  <A>(name: string, body: (event: A) => Effect.fn.Return<void, Error, R>) => {
    const run = Effect.fn(`Directorate.${name}`)(body);

    return (event: A) =>
      asHook(
        serving().pipe(
          Effect.flatMap((enabled) =>
            enabled
              ? run(event).pipe(Effect.provideContext(services))
              : Effect.void
          )
        )
      ).pipe(
        Effect.as(Option.none<HookRefused>()),
        Effect.catchIf(isHookRefused, Effect.succeedSome),
        warnUnlessInterrupted(name),
        Effect.flatMap((outcome) =>
          Option.isOption(outcome) && Option.isSome(outcome)
            ? Effect.fail(new Tool.Error({ message: outcome.value.message }))
            : Effect.void
        )
      );
  };

export const str = Schema.String;
export const strArr = Schema.Array(str);
export const optional = Schema.optionalKey;
export const positiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const actorFromToolContext = (c: Tool.Context) =>
  Actor.make({ agent: c.agent, session: c.sessionID });

const toHostToolError = (error: Error) =>
  error instanceof Tool.Error
    ? error
    : new Tool.Error({ message: error.message });

const installTool =
  <R>(
    services: Context.Context<R>,
    host: Plugin.Context,
    admit: () => Effect.Effect<void, Error>
  ) =>
  <Input extends Schema.Codec<unknown, unknown>>(spec: ToolSpec<R, Input>) => {
    const { description, files = () => [], input, name } = spec;

    const run = Effect.fn(name)(function* run(
      value: Input["Type"],
      c: Tool.Context
    ) {
      yield* admit();

      const seal =
        Predicate.hasProperty(value, "seal") && Predicate.isString(value.seal)
          ? value.seal
          : "*";

      const resources = [seal, ...files(value).filter(Predicate.isString)];

      yield* host.permission.assert({
        action: name,
        agent: c.agent,
        resources,
        save: [],
        sessionID: c.sessionID,
        source: { id: c.id, messageID: c.messageID, type: "tool" },
      });

      return yield* spec.execute(value, c, name);
    });

    return (editor: Editor) =>
      editor.add({
        description,
        execute: (value, c) =>
          run(value, c).pipe(
            Effect.provideContext(services),
            Effect.mapError(toHostToolError)
          ),
        input,
        name,
        options: { codemode: false },
      });
  };

const registerTools = <R>(install: ReturnType<typeof installTool<R>>) =>
  Effect.fnUntraced(function* collectTools(
    register: (tool: DefineTool<R>) => void
  ) {
    const catalog = yield* ToolCatalog;
    let declarations = HashMap.empty<string, ToolDeclaration>();
    const addFreshDefinitionsInOrder: ((editor: Editor) => void)[] = [];

    register((spec) => {
      const { harness = true, lockdown = [], name } = spec;

      declarations = HashMap.set(
        declarations,
        name,
        ToolDeclaration.make({ harness, lockdown, name })
      );
      addFreshDefinitionsInOrder.push(install(spec));
    });
    yield* catalog.declare(declarations);

    return (editor: Editor) => {
      for (const add of addFreshDefinitionsInOrder) {
        add(editor);
      }
    };
  });

type DirectorateCommand = Omit<CommandDefinition, "execute"> & {
  readonly execute: (
    invocation: Parameters<CommandDefinition["execute"]>[0]
  ) => Effect.Effect<void, Error>;
};

const wrapHostCommand =
  (admit: () => Effect.Effect<void, Error>) =>
  (definition: DirectorateCommand): DirectorateCommand => ({
    ...definition,
    execute: (invocation) =>
      admit().pipe(Effect.andThen(() => definition.execute(invocation))),
  });

export const bindHostAdapter = <R>() =>
  Effect.gen(function* bindingHostAdapter() {
    const services = yield* Effect.context<R | Host>();
    const host = yield* Host;
    const admission = yield* ActivationAdmission;
    const admit = () => admission.admit();

    return {
      command: wrapHostCommand(admit),
      hook: wrapHostHook(services, () => admission.serving()),
      refusableHook: wrapRefusableHook(services, () => admission.serving()),
      tools: registerTools(installTool(services, host, admit)),
    };
  });
