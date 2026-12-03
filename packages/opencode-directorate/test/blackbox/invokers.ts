import type { Tool } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { Effect, Predicate, Schema } from "effect";

import { field } from "./world.ts";

/**
 * Validates `data` through a registered schema's Standard Schema interface, as OpenCode validates a tool's or an RPC
 * method's input: its issues, or the value the handler is given.
 */
export const validate = async (
  schema: Tool.ValueSchema,
  data: Schema.Json | undefined
) => {
  const interpretation = Schema.isSchema(schema)
    ? Schema.toStandardSchemaV1(schema)
    : schema;

  const standard = field(interpretation, "~standard");

  if (
    Predicate.hasProperty(standard, "validate") &&
    Predicate.isFunction(standard.validate)
  ) {
    const output = await standard.validate(data);

    if (output.issues) {
      return { issues: [...output.issues] };
    }

    return { value: output.value };
  }

  throw new Error("Unsupported codec registered on blackbox host");
};

/**
 * Calls a tool with its input decoded by the tool's own Effect Schema: a decoding failure fails the call, as the
 * harness's calls do.
 */
export const decodedCall = <Input, Context, Result, E>(
  tool: {
    readonly input: Schema.Codec<Input, Input>;
    readonly execute: (
      input: Input,
      context: Context
    ) => Effect.Effect<Result, E>;
  },
  input: Input,
  context: Context
) =>
  Schema.decodeEffect(tool.input)(input).pipe(
    Effect.flatMap((decoded) => tool.execute(decoded, context))
  );

/** Calls `handlers` one after another, each once the one before it has finished. */
export const inTurn = async <Handler, A>(
  handlers: readonly Handler[],
  call: (handler: Handler) => Promise<A>,
  from = 0
): Promise<void> => {
  const handler = handlers[from];

  if (handler !== undefined) {
    await call(handler);
    await inTurn(handlers, call, from + 1);
  }
};

/** Runs a registered command as OpenCode does, with the invocation exactly as given. */
export const runCommand = (
  commands: ReadonlyMap<string, CommandDefinition>,
  name: string,
  invocation: Parameters<CommandDefinition["execute"]>[0]
) => {
  const definition = commands.get(name);

  if (!definition) {
    throw new Error(`Blackbox host has no command ${name}`);
  }

  return definition.execute(invocation);
};
