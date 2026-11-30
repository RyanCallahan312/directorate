import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Scope } from "effect";
import type { Schema } from "effect";

import { callbacks, required } from "./callbacks.ts";
import { snapshot, startTime } from "./files.ts";
import type { Recording, Roots } from "./recording.ts";
import { checkpoint } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import type { Filing } from "./trace.ts";
import { gate, worldFor } from "./world.ts";
import type { HostEvent, Outcome } from "./world.ts";

const safePath = (root: string, filename: string) => {
  const file = path.resolve(root, filename);

  if (!file.startsWith(`${root}${path.sep}`)) {
    throw new Error(`File outside blackbox world: ${filename}`);
  }

  return file;
};

export const wait = async <A>(
  operation: Promise<A>,
  signal: AbortSignal
): Promise<A> => {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const aborted = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", aborted, { once: true });

  try {
    return await Promise.race([operation, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", aborted);
  }
};

export const driver = (
  plugin: Plugin.Plugin,
  roots: Roots,
  runtime: Runtime,
  trace: Recording,
  signal: AbortSignal
) => {
  const world = worldFor(roots, trace, runtime.now);
  const operations = callbacks(runtime, trace, signal);
  const sent = new Map<string, HostEvent>();
  const idleSent = new Set<string>();
  let current: Awaited<ReturnType<typeof worldActivation>> | undefined;
  let scope: Scope.Closeable | undefined;
  const worldActivation = () => runtime.run(world.activate, { signal });
  const live = () => required(current, "open activation");

  const emit = async (
    key: string,
    event: HostEvent,
    notification: "emit" | "miss"
  ) => {
    if (notification === "miss") {
      return;
    }

    const stamped = { created: runtime.now(), ...event, id: world.eventId() };
    sent.set(key, stamped);
    await runtime.run(live().emit(stamped, true), { signal });
  };

  const repeat = (key: string) => {
    const event = required(sent.get(key), `previously emitted event ${key}`);

    return runtime.run(live().emit(event, true), { signal });
  };

  const open = async (step: number) => {
    if (scope) {
      throw new Error("Activation is already open");
    }

    scope = Scope.makeUnsafe();
    world.crashed.clear();
    world.ack.clear();
    current = await worldActivation();
    await runtime.activate(plugin, current.context, scope, signal);
    await wait(current.pull.promise, signal);
    trace.observe(
      "host.lifecycle",
      "location",
      { operation: "activate" },
      undefined,
      step
    );
  };

  const close = async (step: number, closeSignal = signal) => {
    if (scope) {
      await runtime.close(scope, closeSignal);
      current?.stopped.resolve(true);
      current = undefined;
      scope = undefined;
      trace.observe(
        "host.lifecycle",
        "location",
        { operation: "close" },
        undefined,
        step
      );
    }
  };

  const edit = (file: string, text: string | null, root = roots.repo) => {
    const target = safePath(root, file);

    if (text === null) {
      rmSync(target, { force: true });
    } else {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text);
    }

    trace.observe("host.seed", target, { file: target, text });
  };

  const session = async (
    sessionID: string,
    operation: "create" | "delete",
    notification: "emit" | "miss" | "repeat",
    agent?: string,
    parentID?: string,
    title?: string
  ) => {
    const id = Session.ID.make(sessionID);
    const key = `session:${id}:${operation}`;

    if (notification === "repeat") {
      return repeat(key);
    }

    if (operation === "delete") {
      required(world.sessions.get(id), `session ${id}`).deleted = true;
      await emit(
        key,
        { data: { sessionID: id }, type: "session.deleted" },
        notification
      );
    } else {
      const role = required(agent, `agent for ${id}`);
      world.sessions.set(
        id,
        parentID ? { agent: role, parentID } : { agent: role }
      );
      await emit(
        key,
        {
          data: { agent: role, parentID, sessionID: id, title },
          type: "session.created",
        },
        notification
      );
    }
  };

  const execution = async (
    sessionID: string,
    outcome: "started" | Outcome,
    notification: "emit" | "miss" | "repeat"
  ) => {
    const key = `execution:${sessionID}:${outcome}`;

    if (notification === "repeat") {
      return repeat(key);
    }

    const record = required(
      world.sessions.get(sessionID),
      `session ${sessionID}`
    );

    const now = runtime.now();

    if (outcome === "started") {
      record.busy = now;
    } else {
      record.idle = Math.max(
        record.idle === undefined ? now : record.idle + 1,
        now
      );
      record.outcome = outcome;
      world.project(
        sessionID,
        SessionMessage.Idle.make({
          id: world.hostId(),
          outcome,
          time: world.time(),
          type: "idle",
        })
      );
    }

    await emit(
      key,
      {
        created: now,
        data: {
          error:
            outcome === "failed"
              ? { message: "scripted execution failed" }
              : undefined,
          sessionID,
        },
        type: `session.execution.${outcome}`,
      },
      notification
    );
  };

  const inbox = async (
    sessionID: string,
    operation: "enqueue" | "deliver" | "cancel",
    notification: "emit" | "miss" | "repeat",
    itemID?: string,
    text?: string
  ) => {
    const notificationKey = `inbox:${sessionID}:${operation}:${itemID ?? ""}`;

    if (notification === "repeat") {
      return repeat(notificationKey);
    }

    const id =
      itemID === "$latest"
        ? [...world.queued]
            .toReversed()
            .find((key) => world.inbox.get(key)?.sessionID === sessionID)
        : itemID;

    if (operation === "enqueue") {
      const item = {
        delivery: "queue" as const,
        id:
          itemID === undefined
            ? world.hostId()
            : SessionMessage.ID.make(itemID),
        payload: { text: required(text, "inbox input text") },
        sessionID: Session.ID.make(sessionID),
        time: world.time(),
        type: "user" as const,
      };

      world.inbox.set(item.id, item);
      world.queued.add(item.id);
      await emit(
        notificationKey,
        {
          data: { inboxID: item.id, item, sessionID },
          type: "session.inbox.enqueued",
        },
        notification
      );

      return;
    }

    const key = required(id, `queued inbox item for ${sessionID}`);

    if (operation === "deliver") {
      const item = required(world.inbox.get(key), `inbox item ${key}`);
      world.project(sessionID, item);
    }

    world.queued.delete(key);
    await emit(
      notificationKey,
      {
        data: { inboxID: key, sessionID },
        type:
          operation === "deliver"
            ? "session.inbox.delivered"
            : "session.inbox.cancelled",
      },
      notification
    );
  };

  const seedFiling = (seal: string, sessionID: string): Filing => {
    const at = new Date(startTime).toISOString();

    const file = {
      autoReported: true,
      baseSha: "fixed",
      budgetMinutes: 2,
      children: [],
      createdAt: new Date(startTime - 120_000).toISOString(),
      deadline: at,
      deleted: [],
      description: "fixed reported review",
      directive: { reasons: ["fixed unattended filing"], status: "partial" },
      files: [],
      fingerprint: "fixed",
      gates: {},
      gen: 0,
      headSha: "fixed",
      host: roots.repo,
      id: seal,
      mode: "default",
      owner: "directorate_liaison",
      ownerSession: sessionID,
      pid: process.pid,
      postImage: "worktree",
      refreshes: 0,
      regions: [],
      repo: roots.repo,
      reportedAt: at,
      target: { kind: "local" },
    };

    const filing = { at, seal };
    trace.filings.set(seal, filing);
    edit(`${seal}/seal.json`, JSON.stringify(file), roots.state);
    edit(
      `${seal}/report.md`,
      "# Directive\n\nFixed unattended filing.\n",
      roots.state
    );

    return filing;
  };

  return {
    advance: (millis: number) => runtime.adjust(millis, signal),
    barrier: async (name?: string) => {
      await checkpoint(Boolean(current), signal, current?.pending);
      trace.observe("barrier", "world", {
        files: snapshot(roots.world, trace.archives),
        history: Object.fromEntries(world.history),
        inbox: [...world.queued].map((id) => world.inbox.get(id)),
        name,
        sessions: Object.fromEntries(world.sessions),
        storage: Object.fromEntries(world.storage),
      });
    },
    close,
    command: (
      step: number,
      input: Parameters<typeof operations.command>[2]
    ) => {
      world.attempts.delete(input.sessionID);

      return operations.command(live(), step, input, () => {
        const id = world.attempts.get(input.sessionID);

        return id === undefined
          ? []
          : [{ key: `inbox:${input.sessionID}:${id}`, phase: "answer" }];
      });
    },
    edit,
    entered: (point: string) =>
      wait(
        required(world.gates.get(point), `hold ${point}`).entered.promise,
        signal
      ),
    execution,
    fault: (kind: string, sessionID: string) => {
      if (world.faults.has(sessionID)) {
        throw new Error(`Already armed a fault for ${sessionID}`);
      }

      world.faults.set(sessionID, kind);
    },
    hold: (point: string) => {
      if (world.gates.has(point)) {
        throw new Error(`Already holding ${point}`);
      }

      world.gates.set(point, gate());
    },
    hook: (
      step: number,
      name: string,
      input: Schema.JsonObject,
      sessionID: string
    ) => {
      const owner = required(
        world.sessions.get(sessionID),
        `session ${sessionID}`
      );

      const messages = (world.history.get(sessionID) ?? []).flatMap((item) =>
        item.type === "idle"
          ? []
          : [
              {
                content: [{ text: item.payload.text, type: "text" }],
                id: item.id,
                metadata: item.payload.metadata,
                role: "user",
              },
            ]
      );

      const defaults = name.startsWith("session.")
        ? {
            background: [],
            messages,
            model: { modelID: "fixture", providerID: "oracle" },
            options: {},
            system: [],
            tools: {},
          }
        : { codemode: false, messageID: `msg_oracle_call_${step}` };

      return operations.hook(live(), step, name, {
        ...defaults,
        agent: owner.agent,
        ...input,
        sessionID,
      });
    },
    idle: async (
      step: number,
      sessionID: string,
      notification: "emit" | "miss" | "repeat"
    ) => {
      if (notification === "miss") {
        return;
      }

      if (notification === "repeat" && !idleSent.has(sessionID)) {
        throw new Error(`No idle callback previously sent for ${sessionID}`);
      }

      idleSent.add(sessionID);
      await operations.hook(live(), step, "session.experimental.idle", {
        background: [],
        sessionID,
      });
    },
    inbox,
    leaseLoss: async () => {
      const file = path.join(roots.state, "server.lease");

      if (!existsSync(file)) {
        throw new Error("Cannot lose a lease that was not placed");
      }

      await runtime.remove(file, signal);
      trace.observe("host.leaseLoss", file, { file });
    },
    open,
    release: (point: string) => {
      required(world.gates.get(point), `hold ${point}`).release.resolve(true);
      world.gates.delete(point);
    },
    releaseAll: () => {
      for (const entry of world.gates.values()) {
        entry.release.resolve(true);
      }

      world.gates.clear();
    },
    reload: async (step: number) => {
      await close(step);
      await open(step);
    },
    rpc: (step: number, name: string, input: Schema.Json | undefined) =>
      operations.rpc(live(), step, name, input),
    seedFiling,
    session,
    tool: (step: number, input: Parameters<typeof operations.call>[2]) =>
      operations.call(live(), step, input),
  };
};
