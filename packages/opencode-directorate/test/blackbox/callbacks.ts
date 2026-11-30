import { Agent, Tool } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import type { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import { Cause, Effect, Exit, Predicate, Schema } from "effect";

import type { Causal, Recording } from "./recording.ts";
import type { Runtime } from "./runtime.ts";
import { field, rpcError } from "./world.ts";
import type { HookPayload, worldFor } from "./world.ts";

type Host = Effect.Success<ReturnType<typeof worldFor>["activate"]>;

export const required = <A>(value: A | undefined, what: string): A => {
  if (value === undefined) {
    throw new Error(`Blackbox host has no ${what}`);
  }

  return value;
};

const normalizeFailure = <E>(cause: Cause.Cause<E>) =>
  cause.reasons.map((reason) => {
    if (Cause.isFailReason(reason)) {
      return { error: reason.error, kind: "failure" };
    }

    if (Cause.isDieReason(reason)) {
      return { error: reason.defect, kind: "defect" };
    }

    return { kind: "interrupted" };
  });

const decode = async (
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

const toolAnswer = <A>(name: string, value: A): readonly Causal[] => {
  const content = field(value, "content");

  if (!Predicate.isString(content)) {
    return [];
  }

  if (name === "directorate_seal") {
    const seal = /Containment sealed `(?<id>directorate-[^`]+)`/u.exec(content)
      ?.groups?.id;

    return seal ? [{ key: `seal:${seal}`, phase: "answer" }] : [];
  }

  if (name === "directorate_export") {
    const file =
      /^Exported directorate-\d{14}-[\da-f]{6} to (?<path>.+?\.zip)\./u.exec(
        content
      )?.groups?.path;

    return file ? [{ key: `export:${file}`, phase: "answer" }] : [];
  }

  return [];
};

export const callbacks = (
  runtime: Runtime,
  trace: Recording,
  signal: AbortSignal
) => {
  const invoke = async <A, E>(
    step: number,
    subject: string,
    domain: string,
    name: string,
    effect: Effect.Effect<A, E>,
    kind = "reply",
    causal?: (value: A) => readonly Causal[]
  ) => {
    const result = await runtime.runExit(effect, { signal });

    if (Exit.isSuccess(result)) {
      const edges = causal?.(result.value);
      trace.observe(
        kind,
        subject,
        { domain, name, value: result.value },
        edges?.length ? { causal: edges } : undefined,
        step
      );
    } else {
      trace.observe(
        kind,
        subject,
        { causes: normalizeFailure(result.cause), domain, name },
        undefined,
        step
      );
    }

    return result;
  };

  const call = async (
    host: Host,
    step: number,
    input: { name: string; sessionID: string; agent: string; args: Schema.Json }
  ) => {
    const tool = required(host.tools.get(input.name), `tool ${input.name}`);
    const parsed = await decode(tool.input, input.args);
    const seal = field(input.args, "seal") ?? field(input.args, "recheck");

    const subject = Predicate.isString(seal)
      ? `review:${seal}`
      : `session:${input.sessionID}`;

    if (parsed.issues) {
      trace.observe(
        "reply",
        subject,
        { domain: "tool", issues: parsed.issues, name: input.name },
        undefined,
        step
      );

      return;
    }

    return invoke(
      step,
      subject,
      "tool",
      input.name,
      tool.execute(parsed.value, {
        agent: Agent.ID.make(input.agent),
        id: Tool.CallID.make(`oracle-call-${step}`),
        messageID: SessionMessage.ID.make(`msg_oracle_call_${step}`),
        progress: () => Effect.void,
        sessionID: Session.ID.make(input.sessionID),
      }),
      "reply",
      (value) => toolAnswer(input.name, value)
    );
  };

  const command = (
    host: Host,
    step: number,
    input: {
      name: string;
      sessionID: string;
      text: string;
      delivery?: SessionInbox.Delivery;
    },
    causal: () => readonly Causal[]
  ) => {
    const definition = required(
      host.commands.get(input.name),
      `command ${input.name}`
    );

    return invoke(
      step,
      `ship:${input.sessionID}`,
      "command",
      input.name,
      definition.execute({
        delivery: input.delivery ?? "queue",
        prompt: { text: input.text },
        sessionID: Session.ID.make(input.sessionID),
      }),
      "reply",
      causal
    );
  };

  const hook = async <A extends HookPayload>(
    host: Host,
    step: number,
    name: string,
    input: A
  ) => {
    const mutable = structuredClone(input);
    const subject = String(field(mutable, "sessionID") ?? name);
    const hooks = required(host.hooks.get(name), `hook ${name}`);

    const runHooks = async (index: number): Promise<void> => {
      const handler = hooks[index];

      if (handler) {
        await invoke(
          step,
          `session:${subject}`,
          "hook",
          name,
          handler(mutable),
          "hook.callback"
        );
        await runHooks(index + 1);
      }
    };

    await runHooks(0);

    trace.observe(
      "reply",
      `session:${subject}`,
      { after: mutable, before: input, domain: "hook", name },
      undefined,
      step
    );

    return mutable;
  };

  const rpc = async (
    host: Host,
    step: number,
    name: string,
    input: Schema.Json | undefined
  ) => {
    const { method, schema } = required(host.rpcs.get(name), `RPC ${name}`);
    const parsed = await decode(schema.input, input);

    if (parsed.issues) {
      trace.observe(
        "reply",
        name,
        { domain: "rpc", issues: parsed.issues, name },
        undefined,
        step
      );

      return;
    }

    return invoke(
      step,
      name,
      "rpc",
      name,
      method(parsed.value, { error: rpcError })
    );
  };

  return { call, command, hook, rpc };
};
