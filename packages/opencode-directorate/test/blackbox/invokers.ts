import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { Effect, Predicate, Schema } from "effect";

import { hostResult } from "../host-failure.ts";

export const field = (data: Schema.Unknown["Type"], key: string) =>
  Predicate.hasProperty(data, key) ? data[key] : undefined;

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

  return hostResult(definition.execute.bind(definition), invocation);
};
