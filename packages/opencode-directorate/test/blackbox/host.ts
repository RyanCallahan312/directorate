import { rmSync } from "node:fs";

import type { Schema } from "effect";
import { Exit, Predicate } from "effect";

import { required } from "./callbacks.ts";
import { driver, wait } from "./driver.ts";
import { rootsOf, setup } from "./files.ts";
import { recording } from "./recording.ts";
import { checkpoint, deadLetters, loadPlugin, withRuntime } from "./runtime.ts";
import type { HoldPoint, Script, Step } from "./script.ts";
import type { Filing, RawTrace } from "./trace.ts";
import { field } from "./world.ts";

export type { RawEvent, RawTrace } from "./trace.ts";

const pointKey = (point: HoldPoint) => {
  if ("session" in point) {
    return `${point.kind}:${point.session}`;
  }

  return "key" in point ? `${point.kind}:${point.key}` : point.kind;
};

const recordedTask = async <A>(work: Promise<A>, completed: () => void) => {
  try {
    await work;
    completed();

    return { ok: true } as const;
  } catch (error) {
    return { error, ok: false } as const;
  }
};

type CallStep = Extract<Step, { op: "tool" | "command" | "hook" | "rpc" }>;

const callbackOps = new Set<Step["op"]>(["tool", "command", "hook", "rpc"]);

const recordsOwnReply = (step: Step) =>
  callbackOps.has(step.op) ||
  (step.op === "idle" && step.notification !== "miss");

type ControlStep = Extract<
  Step,
  { op: "hold" | "entered" | "release" | "join" | "advance" | "barrier" }
>;

const program = (
  host: ReturnType<typeof driver>,
  trace: ReturnType<typeof recording>,
  signal: AbortSignal
) => {
  const seals = new Map<string, string>();
  const titles = new Map<string, string>();
  const holds = new Map<string, string>();
  const tasks = new Map<string, ReturnType<typeof recordedTask>>();
  let witness: Filing | undefined;

  const subst = (input: Schema.JsonObject): Schema.JsonObject =>
    Object.fromEntries(
      Object.entries(input).map(([key, value]) => [
        key,
        Predicate.isString(value) && value.startsWith("$")
          ? required(seals.get(value.slice(1)), `seal alias ${value}`)
          : value,
      ])
    );

  const call = async (step: CallStep, index: number) => {
    switch (step.op) {
      case "tool": {
        const exit = await host.tool(index, {
          agent: step.agent,
          args: subst(step.input),
          name: step.name,
          sessionID: step.session,
        });

        if (step.bindSeal && exit && Exit.isSuccess(exit)) {
          const content = field(exit.value, "content");

          const found =
            /(?:Containment sealed|Resumed containment) `(?<seal>directorate-[^`]+)`/u.exec(
              String(content)
            )?.groups?.seal;

          if (found) {
            seals.set(step.bindSeal, found);
          }
        }

        return;
      }

      case "command": {
        await host.command(index, {
          delivery: step.delivery,
          name: step.name,
          sessionID: step.session,
          text: step.text,
        });

        return;
      }

      case "hook": {
        const payload = await host.hook(
          index,
          step.name,
          subst(step.payload),
          step.session
        );

        const callID = field(payload, "id");
        const description = field(field(payload, "input"), "description");

        if (
          step.name === "tool.execute.before" &&
          Predicate.isString(callID) &&
          Predicate.isString(description)
        ) {
          titles.set(callID, description);
        }

        return;
      }

      case "rpc": {
        await host.rpc(
          index,
          `directorate.${step.method}`,
          step.method === "settings" ? undefined : subst(step.input)
        );

        return;
      }

      default: {
        throw new Error("Unsupported blackbox callback");
      }
    }
  };

  const lifecycle = (
    step: Exclude<Step, CallStep | ControlStep>,
    index: number
  ) => {
    switch (step.op) {
      case "activate": {
        return host.open(index);
      }

      case "close": {
        return host.close(index);
      }

      case "reload": {
        return host.reload(index);
      }

      case "leaseLoss": {
        return host.leaseLoss();
      }

      case "seedStored": {
        witness = host.seedFiling(step.seal, step.session);

        return;
      }

      case "sessionCreate": {
        return host.session(
          step.session,
          "create",
          step.notification,
          step.agent,
          step.parent,
          step.titleFromCall === undefined
            ? undefined
            : required(
                titles.get(step.titleFromCall),
                `title from call ${step.titleFromCall}`
              )
        );
      }

      case "sessionDelete": {
        return host.session(step.session, "delete", step.notification);
      }

      case "inboxEnqueue": {
        return host.inbox(
          step.session,
          "enqueue",
          step.notification,
          step.message,
          step.text
        );
      }

      case "inboxSettle": {
        return host.inbox(
          step.session,
          step.action,
          step.notification,
          step.message
        );
      }

      case "execution": {
        return host.execution(step.session, step.outcome, step.notification);
      }

      case "idle": {
        return host.idle(index, step.session, step.notification);
      }

      case "edit": {
        return host.edit(step.path, step.text);
      }

      case "fault": {
        return host.fault(step.kind, step.session);
      }

      default: {
        throw new Error("Unsupported blackbox operation");
      }
    }
  };

  const join = async (task: string) => {
    const joined = await wait(
      required(tasks.get(task), `task ${task}`),
      signal
    );

    tasks.delete(task);

    if (!joined.ok) {
      throw joined.error;
    }
  };

  const control = (step: ControlStep) => {
    switch (step.op) {
      case "hold": {
        const point = pointKey(step.point);

        if (holds.has(step.slot)) {
          throw new Error(`Duplicate hold slot ${step.slot}`);
        }

        host.hold(point, step.after ?? 0);
        holds.set(step.slot, point);

        return;
      }

      case "entered": {
        return host.entered(
          required(holds.get(step.slot), `hold slot ${step.slot}`)
        );
      }

      case "release": {
        host.release(required(holds.get(step.slot), `hold slot ${step.slot}`));
        holds.delete(step.slot);

        return;
      }

      case "join": {
        return join(step.task);
      }

      case "advance": {
        return host.advance(step.ms);
      }

      case "barrier": {
        return host.barrier();
      }

      default: {
        throw new Error("Unsupported blackbox control");
      }
    }
  };

  const start = (step: Step, index: number) => {
    switch (step.op) {
      case "command":
      case "hook":
      case "rpc":
      case "tool": {
        return call(step, index);
      }

      case "advance":
      case "barrier":
      case "entered":
      case "hold":
      case "join":
      case "release": {
        return control(step);
      }

      default: {
        return lifecycle(step, index);
      }
    }
  };

  return async (script: Script) => {
    const runAt = async (index: number): Promise<void> => {
      const step = script.steps[index];

      if (!step) {
        return;
      }

      signal.throwIfAborted();
      trace.position(index);
      const task = "task" in step && step.op !== "join" ? step.task : undefined;

      if (task !== undefined && tasks.has(task)) {
        throw new Error(`Duplicate task ${task}`);
      }

      try {
        const work = start(step, index);

        if (task === undefined) {
          if (work instanceof Promise) {
            await wait<unknown>(work, signal);
          }
        } else {
          tasks.set(
            task,
            recordedTask(Promise.resolve(work), () => {
              if (!recordsOwnReply(step)) {
                trace.observe(
                  "reply",
                  "script",
                  { op: step.op, outcome: "completed", task },
                  undefined,
                  index
                );
              }
            })
          );
        }
      } catch (error) {
        throw new Error(`Script failed at step ${index} (${step.op})`, {
          cause: error,
        });
      }

      trace.observe(
        "step",
        "script",
        {
          action: step.op === "inboxSettle" ? step.action : undefined,
          op: step.op,
          task: "task" in step ? step.task : undefined,
        },
        undefined,
        index
      );

      await runAt(index + 1);
    };

    await runAt(0);

    if (tasks.size || holds.size) {
      throw new Error(
        `Script left unjoined tasks or holds: ${[...tasks.keys(), ...holds.keys()].join(", ")}`
      );
    }

    return witness;
  };
};

/** One isolated OpenCode world on the installed public server entry. */
export const runScript = async (
  entry: URL,
  script: Script
): Promise<RawTrace> => {
  const roots = rootsOf();
  const trace = recording();
  const before = deadLetters();
  const signal = AbortSignal.timeout(10_000);
  trace.fresh("pid", process.pid, "process");

  try {
    const plugin = await loadPlugin(entry);

    const { filingReplay, measure } = await withRuntime(
      roots,
      setup(roots),
      trace,
      async (runtime) => {
        const host = driver(plugin, roots, runtime, trace, signal);
        let filing: Filing | undefined;

        try {
          filing = await program(host, trace, signal)(script);
        } finally {
          host.releaseAll();
          const closing = AbortSignal.timeout(5000);
          await host.close(trace.step(), closing);
          await checkpoint(false, closing);
        }

        return { filingReplay: filing, measure: host.measure };
      }
    );

    measure();

    const result = {
      deadLetters: deadLetters() - before,
      events: trace.events,
      freshIds: trace.freshIds,
      roots: { HOME: roots.home, REPO: roots.repo, STATE: roots.state },
    };

    return filingReplay ? { ...result, filingReplay } : result;
  } finally {
    rmSync(roots.world, { force: true, recursive: true });
  }
};
